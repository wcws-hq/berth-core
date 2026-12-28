import { schedule, type Tx } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { nextRunAfter } from "../backup/cron";
import { loadServiceContext } from "../deploy/context";
import {
	executeRun,
	hasActiveRun,
	insertRun,
	type RunRef,
	reapStaleRuns,
	type ScheduleRuntime,
	skipReason,
} from "./runner";

const log = getLogger("schedule.scheduler");

export type SchedulerOptions = {
	/** How often to look for due schedules. */
	tickMs: number;
	/** A firing due longer ago than this was missed (the control plane was down) and is recorded, not run. */
	missedGraceMs: number;
	/** Schedules claimed per tick. */
	batch: number;
};

const DEFAULT_SCHEDULER_OPTIONS: SchedulerOptions = {
	tickMs: 15_000,
	missedGraceMs: 2 * 60_000,
	batch: 50,
};

/**
 * In-process cron runner for service schedules, modelled on the backup scheduler. Each tick runs in one
 * transaction that first takes a try-advisory lock, so of any number of API instances exactly one claims work
 * per tick. The claim (`next_run_at` moved forward, `schedule_run` inserted) commits before anything is sent to a
 * node, so a due firing can never run twice, and `next_run_at` lives in the database, which is what makes the
 * scheduler resume after a restart. A firing that was missed while the control plane was down is recorded as
 * skipped and not replayed: a cron job fires at its times, it is not owed catch-up runs.
 */
export class ScheduleScheduler {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly opts: SchedulerOptions;

	constructor(
		private readonly rt: ScheduleRuntime,
		opts: Partial<SchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_SCHEDULER_OPTIONS, ...opts };
	}

	/** Begin ticking: once now (catches firings that came due while the API was down), then every `tickMs`. */
	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "schedule scheduler tick failed"),
			);
		};
		run();
		this.timer = setInterval(run, this.opts.tickMs);
		this.timer.unref();
	}

	/** Stop ticking and wait for the tick in progress. Commands already sent to nodes keep running there. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass. Returns how many commands were started by this instance. */
	async tick(): Promise<number> {
		const now = this.rt.now();
		const claimed = await this.rt.db.transaction(async (tx) => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.schedule.scheduler')) as ok`,
			);
			if (!lock[0]?.ok) return [];
			await reapStaleRuns(tx, now);
			return this.claimDue(tx, now);
		});
		for (const run of claimed) void executeRun(this.rt, run);
		return claimed.length;
	}

	private async claimDue(tx: Tx, now: Date): Promise<RunRef[]> {
		const due = await tx
			.select()
			.from(schedule)
			.where(and(eq(schedule.enabled, true), lte(schedule.nextRunAt, now)))
			.orderBy(asc(schedule.nextRunAt))
			.limit(this.opts.batch)
			.for("update", { skipLocked: true });

		const started: RunRef[] = [];
		for (const s of due) {
			const scheduledFor = s.nextRunAt ?? now;
			let next: Date | null = null;
			let invalid = false;
			try {
				next = nextRunAfter(s.cron, now);
			} catch {
				invalid = true;
			}
			await tx
				.update(schedule)
				.set({
					lastRunAt: now,
					nextRunAt: next,
					enabled: !invalid && next !== null,
					updatedAt: now,
				})
				.where(eq(schedule.id, s.id));

			const skip = async (reason: string) => {
				await insertRun(tx, s, {
					status: "skipped",
					trigger: "schedule",
					now,
					scheduledFor,
					reason,
					createdBy: null,
				});
			};
			if (invalid) {
				await skip("The schedule was disabled because its cron expression is no longer valid.");
				continue;
			}
			if (now.getTime() - scheduledFor.getTime() > this.opts.missedGraceMs) {
				await skip(
					`Missed the run scheduled for ${scheduledFor.toISOString()}: the control plane was not running.`,
				);
				continue;
			}
			if (await hasActiveRun(tx, s.id)) {
				await skip("Skipped: the previous run is still running.");
				continue;
			}
			const stopped = skipReason(await loadServiceContext(this.rt.db, s.serviceId));
			if (stopped) {
				await skip(stopped);
				continue;
			}
			const run = await insertRun(tx, s, {
				status: "running",
				trigger: "schedule",
				now,
				scheduledFor,
				reason: null,
				createdBy: null,
			});
			started.push({
				id: run.id,
				organizationId: s.organizationId,
				scheduleId: s.id,
				serviceId: s.serviceId,
			});
		}
		return started;
	}
}
