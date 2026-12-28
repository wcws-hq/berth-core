import { notificationDelivery } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, asc, count, eq, gt, inArray, lt, lte, ne } from "drizzle-orm";
import {
	attemptDelivery,
	DEFAULT_RETRY,
	type DeliveryDeps,
	type DeliveryRow,
	type RetryPolicy,
} from "./delivery";
import type { sendNotification } from "./providers";

const log = getLogger("notification.worker");

export type WorkerOptions = {
	tickMs: number;
	/** Deliveries claimed per tick. */
	batch: number;
	/** Deliveries sent at the same time within one tick. */
	concurrency: number;
	/** Most attempts one channel gets per minute; the rest wait. */
	ratePerMinute: number;
	/** A `sending` row older than this belongs to a crashed process and is retried. */
	staleLockMs: number;
	/** Finished deliveries are kept this long. */
	retentionDays: number;
	retry: RetryPolicy;
	now: () => Date;
	random: () => number;
	send?: typeof sendNotification;
};

const DEFAULT_WORKER_OPTIONS: WorkerOptions = {
	tickMs: 5_000,
	batch: 25,
	concurrency: 4,
	ratePerMinute: 20,
	staleLockMs: 2 * 60_000,
	retentionDays: 30,
	retry: DEFAULT_RETRY,
	now: () => new Date(),
	random: Math.random,
};

const RATE_WAIT_MS = 15_000;
const PRUNE_EVERY_MS = 60 * 60_000;

/**
 * Sends queued notification deliveries. Rows are claimed with `FOR UPDATE SKIP LOCKED`, so several API
 * instances can run it at once; a channel never gets more than `ratePerMinute` attempts per minute (counted in
 * the database, so the limit holds across instances), and a failed attempt is rescheduled with exponential backoff.
 */
export class DeliveryWorker {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private lastPrune = 0;
	private readonly opts: WorkerOptions;

	constructor(
		private readonly deps: DeliveryDeps,
		opts: Partial<WorkerOptions> = {},
	) {
		this.opts = { ...DEFAULT_WORKER_OPTIONS, ...opts };
	}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.kick(), this.opts.tickMs);
		this.timer.unref();
		this.kick();
	}

	/** Run a pass soon (a delivery was just queued). Passes never overlap. */
	kick(): void {
		this.ticking = this.ticking
			.then(() => this.tick())
			.catch((err: unknown) => log.error({ err }, "notification worker tick failed"));
	}

	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass. Returns how many deliveries were attempted. */
	async tick(): Promise<number> {
		const now = this.opts.now();
		await this.recoverStale(now);
		const claimed = await this.claim(now);
		// Rows of one channel go one after another (so its rate limit sees each attempt); channels go in parallel.
		const byChannel = new Map<string, DeliveryRow[]>();
		for (const row of claimed)
			byChannel.set(row.channelId, [...(byChannel.get(row.channelId) ?? []), row]);
		const groups = [...byChannel.values()];
		let attempted = 0;
		for (let i = 0; i < groups.length; i += this.opts.concurrency) {
			const counts = await Promise.all(
				groups.slice(i, i + this.opts.concurrency).map(async (rows) => {
					let n = 0;
					for (const row of rows) if (await this.process(row, now)) n++;
					return n;
				}),
			);
			attempted += counts.reduce((a, b) => a + b, 0);
		}
		if (now.getTime() - this.lastPrune > PRUNE_EVERY_MS) {
			this.lastPrune = now.getTime();
			await this.prune(now);
		}
		return attempted;
	}

	private async recoverStale(now: Date): Promise<void> {
		await this.deps.db
			.update(notificationDelivery)
			.set({ status: "pending", lockedAt: null })
			.where(
				and(
					eq(notificationDelivery.status, "sending"),
					lt(notificationDelivery.lockedAt, new Date(now.getTime() - this.opts.staleLockMs)),
				),
			);
	}

	private claim(now: Date): Promise<DeliveryRow[]> {
		return this.deps.db.transaction(async (tx) => {
			const due = await tx
				.select({ id: notificationDelivery.id })
				.from(notificationDelivery)
				.where(
					and(
						eq(notificationDelivery.status, "pending"),
						lte(notificationDelivery.nextAttemptAt, now),
					),
				)
				.orderBy(asc(notificationDelivery.nextAttemptAt))
				.limit(this.opts.batch)
				.for("update", { skipLocked: true });
			if (due.length === 0) return [];
			return tx
				.update(notificationDelivery)
				.set({ status: "sending", lockedAt: now })
				.where(
					and(
						inArray(
							notificationDelivery.id,
							due.map((d) => d.id),
						),
						eq(notificationDelivery.status, "pending"),
					),
				)
				.returning();
		});
	}

	/** Returns true when an attempt was made, false when the channel was over its rate and the row was put back. */
	private async process(row: DeliveryRow, now: Date): Promise<boolean> {
		if (await this.overRate(row, now)) {
			await this.deps.db
				.update(notificationDelivery)
				.set({
					status: "pending",
					lockedAt: null,
					nextAttemptAt: new Date(now.getTime() + RATE_WAIT_MS),
				})
				.where(eq(notificationDelivery.id, row.id));
			return false;
		}
		await attemptDelivery(this.deps, row, {
			now,
			retry: this.opts.retry,
			random: this.opts.random,
			...(this.opts.send ? { send: this.opts.send } : {}),
		});
		return true;
	}

	private async overRate(row: DeliveryRow, now: Date): Promise<boolean> {
		const [recent] = await this.deps.db
			.select({ n: count() })
			.from(notificationDelivery)
			.where(
				and(
					eq(notificationDelivery.channelId, row.channelId),
					eq(notificationDelivery.isTest, false),
					ne(notificationDelivery.id, row.id),
					gt(notificationDelivery.lastAttemptAt, new Date(now.getTime() - 60_000)),
				),
			);
		return (recent?.n ?? 0) >= this.opts.ratePerMinute;
	}

	private async prune(now: Date): Promise<void> {
		const cutoff = new Date(now.getTime() - this.opts.retentionDays * 86_400_000);
		await this.deps.db
			.delete(notificationDelivery)
			.where(
				and(lt(notificationDelivery.createdAt, cutoff), ne(notificationDelivery.status, "pending")),
			);
	}
}
