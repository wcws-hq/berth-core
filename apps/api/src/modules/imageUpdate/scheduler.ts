import { node, service, serviceImageCheck } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import type { Deps } from "../../deps";
import { orgsWithoutImageUpdateChecks } from "../settings/service";
import { checkServiceImage } from "./service";

const log = getLogger("imageUpdate.scheduler");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type ImageUpdateSchedulerOptions = {
	/** How often to look for services that are due. */
	intervalMs: number;
	/** First look after start, so a restart loop does not ask every registry again and again. */
	firstDelayMs: number;
	/** A service is checked again when its last check is older than this. */
	dueAfterMs: number;
	/** A check that failed is retried after this, so a server that was offline is not skipped for a day. */
	retryAfterMs: number;
	/** Services checked per look. The rest wait for the next one. */
	batch: number;
	now: () => Date;
};

const DEFAULT_OPTIONS: ImageUpdateSchedulerOptions = {
	intervalMs: 15 * MINUTE_MS,
	firstDelayMs: 2 * MINUTE_MS,
	dueAfterMs: 24 * HOUR_MS,
	retryAfterMs: HOUR_MS,
	batch: 20,
	now: () => new Date(),
};

/**
 * The daily image update check. Each look takes the services that run a prebuilt image on an agent that can check,
 * never checked or last checked too long ago, and asks their nodes one after the other. Organizations that turned it
 * off (Settings > Policy) are left out. Several API instances may check the same service; the cost is one more
 * registry request, and the stored answer is replaced either way.
 */
export class ImageUpdateScheduler {
	private timer: NodeJS.Timeout | undefined;
	private first: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private running = false;
	private readonly opts: ImageUpdateSchedulerOptions;

	constructor(
		private readonly deps: Pick<Deps, "db" | "keyring">,
		opts: Partial<ImageUpdateSchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "image update check failed"),
			);
		};
		this.first = setTimeout(run, this.opts.firstDelayMs);
		this.timer = setInterval(run, this.opts.intervalMs);
		this.first.unref();
		this.timer.unref();
	}

	async stop(): Promise<void> {
		clearTimeout(this.first);
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One look. Returns how many services were checked. */
	async tick(): Promise<number> {
		if (this.running) return 0;
		this.running = true;
		try {
			return await this.checkDue();
		} finally {
			this.running = false;
		}
	}

	private async checkDue(): Promise<number> {
		const { db } = this.deps;
		const now = this.opts.now();
		const dueBefore = new Date(now.getTime() - this.opts.dueAfterMs);
		const retryBefore = new Date(now.getTime() - this.opts.retryAfterMs);
		const off = await orgsWithoutImageUpdateChecks(db);
		const imageOf = sql`(${service.spec} -> 'source' ->> 'image')`;
		const due = await db
			.select({ svc: service })
			.from(service)
			.innerJoin(node, eq(node.id, service.nodeId))
			.leftJoin(serviceImageCheck, eq(serviceImageCheck.serviceId, service.id))
			.where(
				and(
					sql`${service.spec} -> 'source' ->> 'type' = 'image'`,
					// A digest reference never changes, and a node only answers for an agent that has the capability.
					sql`${imageOf} not like '%@sha256:%'`,
					eq(node.runtime, "docker"),
					ne(node.status, "revoked"),
					sql`${node.capabilities} @> '["imageCheck"]'::jsonb`,
					off.length > 0 ? notInArray(service.organizationId, off) : undefined,
					or(
						isNull(serviceImageCheck.serviceId),
						sql`${serviceImageCheck.image} <> ${imageOf}`,
						lt(serviceImageCheck.checkedAt, dueBefore),
						and(
							eq(serviceImageCheck.status, "failed"),
							lt(serviceImageCheck.checkedAt, retryBefore),
						),
					),
				),
			)
			.orderBy(sql`${serviceImageCheck.checkedAt} asc nulls first`)
			.limit(this.opts.batch);
		for (const { svc } of due) {
			try {
				await checkServiceImage(this.deps, svc, now);
			} catch (err) {
				log.warn({ err, serviceId: svc.id }, "scheduled image update check failed");
			}
		}
		return due.length;
	}
}
