import { uptimeCheck } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { runCheck, type UptimeRuntime } from "./runner";
import { withJitter } from "./state";
import { aggregateHourly, type PruneResult, pruneUptime } from "./stats";

const log = getLogger("uptime.scheduler");

export type UptimeSchedulerOptions = {
	/** How often to look for due checks. The shortest interval is 30 s, so a few seconds of slack is invisible. */
	tickMs: number;
	/** Probes running at once on this instance. */
	concurrency: number;
	/** How often the hourly roll-up and the retention pass run. */
	maintenanceMs: number;
};

const DEFAULT_OPTIONS: UptimeSchedulerOptions = {
	tickMs: 5_000,
	concurrency: 20,
	maintenanceMs: 5 * 60_000,
};

/** Checks waiting for a slot are capped at this many times the concurrency, so a slow network cannot pile up work. */
const QUEUE_FACTOR = 4;

/**
 * Runs the uptime checks. Each tick takes a try-advisory lock and claims the due checks in one transaction: it moves
 * their persisted `next_run_at` forward (with jitter) before anything is probed, so a check never runs twice for one
 * due time even with several API instances, and a restart resumes from the stored times. Probes then run with
 * bounded concurrency. The same loop rolls answers up into hourly rows and prunes what is past retention.
 */
export class UptimeScheduler {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly active = new Set<Promise<void>>();
	private slots: number;
	private readonly waiting: Array<() => void> = [];
	private lastMaintenance = 0;
	private readonly opts: UptimeSchedulerOptions;

	constructor(
		private readonly rt: UptimeRuntime,
		opts: Partial<UptimeSchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
		this.slots = this.opts.concurrency;
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick()
				.then(() => this.maintainIfDue())
				.catch((err: unknown) => log.error({ err }, "uptime scheduler tick failed"));
		};
		run();
		this.timer = setInterval(run, this.opts.tickMs);
		this.timer.unref();
	}

	/** Stop ticking and wait for the probes in flight. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
		await this.idle();
	}

	/** Resolves when no probe is running or waiting. For shutdown and tests. */
	async idle(): Promise<void> {
		while (this.active.size > 0) await Promise.allSettled([...this.active]);
	}

	/** Claim the due checks and start them. Returns how many were claimed. */
	async tick(): Promise<number> {
		const room = this.opts.concurrency * QUEUE_FACTOR - this.active.size;
		if (room <= 0) return 0;
		const now = this.rt.now();
		const claimed = await this.rt.db.transaction(async (tx) => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.uptime.scheduler')) as ok`,
			);
			if (!lock[0]?.ok) return [];
			const due = await tx
				.select()
				.from(uptimeCheck)
				.where(and(eq(uptimeCheck.enabled, true), lte(uptimeCheck.nextRunAt, now)))
				.orderBy(asc(uptimeCheck.nextRunAt))
				.limit(room)
				.for("update", { skipLocked: true });
			for (const check of due) {
				const next = new Date(now.getTime() + withJitter(check.intervalSec, this.rt.random) * 1000);
				await tx.update(uptimeCheck).set({ nextRunAt: next }).where(eq(uptimeCheck.id, check.id));
			}
			return due;
		});
		for (const check of claimed) {
			const job = this.withSlot(() => runCheck(this.rt, check)).finally(() =>
				this.active.delete(job),
			);
			this.active.add(job);
		}
		return claimed.length;
	}

	private async withSlot(fn: () => Promise<void>): Promise<void> {
		if (this.slots <= 0) await new Promise<void>((resolve) => this.waiting.push(resolve));
		else this.slots--;
		try {
			await fn();
		} finally {
			const next = this.waiting.shift();
			if (next) next();
			else this.slots++;
		}
	}

	private async maintainIfDue(): Promise<void> {
		const now = this.rt.now().getTime();
		if (now - this.lastMaintenance < this.opts.maintenanceMs) return;
		this.lastMaintenance = now;
		await this.maintain();
	}

	/** Roll answers up into hourly rows and prune. One instance at a time; others skip it. */
	async maintain(): Promise<PruneResult | null> {
		const now = this.rt.now().getTime();
		return this.rt.db.transaction(async (tx) => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.uptime.maintenance')) as ok`,
			);
			if (!lock[0]?.ok) return null;
			await aggregateHourly(tx, now);
			return pruneUptime(tx, now);
		});
	}
}
