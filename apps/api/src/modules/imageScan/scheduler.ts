import { deployment, node, service, serviceImageScan } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import type { Deps } from "../../deps";
import { orgsWithImageScans } from "../settings/service";
import { RUNNING_STALE_MS, startImageScan } from "./service";

const log = getLogger("imageScan.scheduler");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type ImageScanSchedulerOptions = {
	/** How often to look for services that are due. */
	intervalMs: number;
	/** First look after start, so a restart loop does not start scans again and again. */
	firstDelayMs: number;
	/** A service is scanned again when its last scan is older than this. */
	dueAfterMs: number;
	/** A scan that failed is retried after this. */
	retryAfterMs: number;
	/** Services scanned per look, one after the other. The rest wait for the next look. */
	batch: number;
	now: () => Date;
};

const DEFAULT_OPTIONS: ImageScanSchedulerOptions = {
	intervalMs: 30 * MINUTE_MS,
	firstDelayMs: 5 * MINUTE_MS,
	dueAfterMs: 7 * 24 * HOUR_MS,
	retryAfterMs: 6 * HOUR_MS,
	batch: 5,
	now: () => new Date(),
};

/**
 * The weekly vulnerability scan, only for organizations that turned it on (Settings > Policy). Each look takes the
 * running services that have deployed, on a Docker node whose agent can scan, whose scan is missing or too old, and
 * scans them one at a time: a scan takes minutes and the node runs one scanner at a time anyway. A deployment never
 * starts a scan by itself, it only marks the old result out of date.
 */
export class ImageScanScheduler {
	private timer: NodeJS.Timeout | undefined;
	private first: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private running = false;
	private readonly opts: ImageScanSchedulerOptions;

	constructor(
		private readonly deps: Pick<Deps, "db">,
		opts: Partial<ImageScanSchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "scheduled image scans failed"),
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

	/** One look. Returns how many services were scanned. */
	async tick(): Promise<number> {
		if (this.running) return 0;
		this.running = true;
		try {
			return await this.scanDue();
		} finally {
			this.running = false;
		}
	}

	private async scanDue(): Promise<number> {
		const { db } = this.deps;
		const now = this.opts.now();
		const orgs = await orgsWithImageScans(db);
		if (orgs.length === 0) return 0;
		const dueBefore = new Date(now.getTime() - this.opts.dueAfterMs);
		const retryBefore = new Date(now.getTime() - this.opts.retryAfterMs);
		const hungBefore = new Date(now.getTime() - RUNNING_STALE_MS);
		const imageOf = sql`(${service.spec} -> 'source' ->> 'image')`;
		const due = await db
			.select({ svc: service })
			.from(service)
			.innerJoin(node, eq(node.id, service.nodeId))
			.leftJoin(serviceImageScan, eq(serviceImageScan.serviceId, service.id))
			.where(
				and(
					inArray(service.organizationId, orgs),
					eq(service.desiredState, "running"),
					eq(node.runtime, "docker"),
					ne(node.status, "revoked"),
					sql`${node.capabilities} @> '["imageScan"]'::jsonb`,
					// Something that was deployed: a service that never ran has no image on the node.
					sql`exists (select 1 from ${deployment} where ${deployment.serviceId} = ${service.id} and ${deployment.status} = 'succeeded')`,
					or(
						isNull(serviceImageScan.serviceId),
						sql`(${service.spec} -> 'source' ->> 'type' = 'image' and ${serviceImageScan.image} <> ${imageOf})`,
						lt(serviceImageScan.finishedAt, dueBefore),
						and(
							eq(serviceImageScan.status, "failed"),
							lt(serviceImageScan.finishedAt, retryBefore),
						),
						and(eq(serviceImageScan.status, "running"), lt(serviceImageScan.startedAt, hungBefore)),
					),
				),
			)
			.orderBy(sql`${serviceImageScan.finishedAt} asc nulls first`)
			.limit(this.opts.batch);
		for (const { svc } of due) {
			try {
				const started = await startImageScan(this.deps, svc, now);
				await started.done;
			} catch (err) {
				log.warn({ err, serviceId: svc.id }, "scheduled image scan failed");
			}
		}
		return due.length;
	}
}
