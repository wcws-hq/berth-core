import { appendAudit, backupRun, backupSchedule, type Tx } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { newId } from "@wcws/shared";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { nextRunAfter } from "./cron";
import { publishBackupEvent } from "./events";
import { type BackupRuntime, executeRun, hasActiveRun, reapStaleRuns } from "./runner";

const log = getLogger("backup.scheduler");

export type SchedulerOptions = {
	/** How often to look for due schedules. */
	tickMs: number;
	/** A schedule due longer ago than this was missed (the control plane was down) and is recorded as such. */
	missedGraceMs: number;
	/** Schedules claimed per tick. */
	batch: number;
	now: () => Date;
};

const DEFAULT_SCHEDULER_OPTIONS: SchedulerOptions = {
	tickMs: 30_000,
	missedGraceMs: 2 * 60_000,
	batch: 20,
	now: () => new Date(),
};

type Claimed = {
	id: string;
	organizationId: string;
	serviceId: string;
	targetId: string;
	scheduleId: string;
	kind: "database" | "volume";
	volumeName: string | null;
};

/**
 * In-process cron runner for backup schedules. Every tick runs in one transaction that first takes
 * a try-advisory lock, so of any number of API instances exactly one claims work per tick; the
 * claim itself (`next_run_at` moved forward, `backup_run` inserted) commits before anything is
 * sent to a node, so a due schedule can never run twice. `next_run_at` lives in the database,
 * which is what makes the scheduler resume after a restart.
 */
export class BackupScheduler {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly opts: SchedulerOptions;

	constructor(
		private readonly rt: BackupRuntime,
		opts: Partial<SchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_SCHEDULER_OPTIONS, ...opts };
	}

	/** Begin ticking: once now (catches schedules that came due while the API was down), then every `tickMs`. */
	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "backup scheduler tick failed"),
			);
		};
		run();
		this.timer = setInterval(run, this.opts.tickMs);
		this.timer.unref();
	}

	/**
	 * Stop ticking and wait for the tick in progress, so no claim is left half done. Dumps already
	 * sent to nodes keep running there; their rows are finished by the next API start or reaped.
	 */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass. Returns how many backups were started by this instance. */
	async tick(): Promise<number> {
		const now = this.opts.now();
		const claimed = await this.rt.db.transaction(async (tx) => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.backup.scheduler')) as ok`,
			);
			if (!lock[0]?.ok) return [];
			await reapStaleRuns(tx, now);
			return this.claimDue(tx, now);
		});
		for (const run of claimed) {
			void executeRun(this.rt, { ...run, scheduleId: run.scheduleId });
		}
		return claimed.length;
	}

	private async claimDue(tx: Tx, now: Date): Promise<Claimed[]> {
		const due = await tx
			.select()
			.from(backupSchedule)
			.where(and(eq(backupSchedule.enabled, true), lte(backupSchedule.nextRunAt, now)))
			.orderBy(asc(backupSchedule.nextRunAt))
			.limit(this.opts.batch)
			.for("update", { skipLocked: true });

		const started: Claimed[] = [];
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
				.update(backupSchedule)
				.set({
					lastRunAt: now,
					nextRunAt: next,
					enabled: !invalid && next !== null,
					updatedAt: now,
				})
				.where(eq(backupSchedule.id, s.id));

			const record = async (
				status: "running" | "failed",
				error: string | null,
			): Promise<string> => {
				const id = newId("brn");
				await tx.insert(backupRun).values({
					id,
					organizationId: s.organizationId,
					serviceId: s.serviceId,
					scheduleId: s.id,
					kind: s.kind,
					volumeName: s.volumeName,
					targetId: s.targetId,
					status,
					trigger: "schedule",
					error,
					startedAt: now,
					finishedAt: status === "failed" ? now : null,
					createdBy: null,
				});
				publishBackupEvent({
					organizationId: s.organizationId,
					kind: "backup",
					runId: id,
					serviceId: s.serviceId,
					volume: s.volumeName,
					status,
					error,
					at: now.toISOString(),
				});
				return id;
			};

			if (invalid) {
				await record(
					"failed",
					"The schedule was disabled because its cron expression is no longer valid.",
				);
				continue;
			}
			if (now.getTime() - scheduledFor.getTime() > this.opts.missedGraceMs) {
				await record(
					"failed",
					`Missed the run scheduled for ${scheduledFor.toISOString()}: the control plane was not running. A catch-up backup follows.`,
				);
			}
			if (await hasActiveRun(tx, s.serviceId, now)) {
				await record(
					"failed",
					`Skipped: the previous backup or restore of this ${s.kind === "volume" ? "service" : "database"} is still running.`,
				);
				continue;
			}
			const id = await record("running", null);
			await appendAudit(tx, {
				organizationId: s.organizationId,
				actorType: "system",
				actorLabel: "backup-scheduler",
				action: "backup.run",
				resourceType: "service",
				resourceId: s.serviceId,
				metadata: {
					trigger: "schedule",
					runId: id,
					scheduleId: s.id,
					...(s.kind === "volume" ? { kind: "volume", volumeName: s.volumeName } : {}),
				},
			});
			started.push({
				id,
				organizationId: s.organizationId,
				serviceId: s.serviceId,
				targetId: s.targetId,
				scheduleId: s.id,
				kind: s.kind,
				volumeName: s.volumeName,
			});
		}
		return started;
	}
}
