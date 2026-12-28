import { appendAudit, node, nodeCleanupRun, nodeCleanupSchedule, type Tx } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { newId, readStoredTargets } from "@wcws/shared";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { nextRunAfter } from "../backup/cron";
import {
	type CleanupRuntime,
	executeCleanup,
	hasActiveCleanup,
	type RunRef,
	reapStaleCleanups,
} from "./cleanup";

const log = getLogger("node.cleanup.scheduler");

export type CleanupSchedulerOptions = {
	/** How often to look for due schedules. */
	tickMs: number;
	/** A firing due longer ago than this was missed (the control plane was down) and is recorded, not run. */
	missedGraceMs: number;
	/** Schedules claimed per tick. */
	batch: number;
};

const DEFAULT_OPTIONS: CleanupSchedulerOptions = {
	tickMs: 30_000,
	missedGraceMs: 5 * 60_000,
	batch: 20,
};

/**
 * Cron runner for per-node cleanups, modelled on the schedule and backup schedulers. Each tick runs in one
 * transaction that first takes a try-advisory lock, so of any number of API instances exactly one claims work
 * per tick. The claim (`next_run_at` moved forward, `node_cleanup_run` inserted) commits before anything is sent
 * to a node, so a due firing never runs twice, and `next_run_at` lives in the database, so it resumes after a
 * restart. A missed firing, a firing while the previous run is still going and a firing while the node is
 * offline are recorded as skipped and not replayed.
 */
export class CleanupScheduler {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly opts: CleanupSchedulerOptions;

	constructor(
		private readonly rt: CleanupRuntime,
		opts: Partial<CleanupSchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "cleanup scheduler tick failed"),
			);
		};
		run();
		this.timer = setInterval(run, this.opts.tickMs);
		this.timer.unref();
	}

	/** Stop ticking and wait for the tick in progress. Cleanups already sent to nodes keep running there. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass. Returns how many cleanups were started by this instance. */
	async tick(): Promise<number> {
		const now = this.rt.now();
		const claimed = await this.rt.db.transaction(async (tx) => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.cleanup.scheduler')) as ok`,
			);
			if (!lock[0]?.ok) return [];
			await reapStaleCleanups(tx, now);
			return this.claimDue(tx, now);
		});
		for (const run of claimed) void executeCleanup(this.rt, run);
		return claimed.length;
	}

	private async claimDue(tx: Tx, now: Date): Promise<RunRef[]> {
		const due = await tx
			.select()
			.from(nodeCleanupSchedule)
			.where(and(eq(nodeCleanupSchedule.enabled, true), lte(nodeCleanupSchedule.nextRunAt, now)))
			.orderBy(asc(nodeCleanupSchedule.nextRunAt))
			.limit(this.opts.batch)
			.for("update", { skipLocked: true });

		const started: RunRef[] = [];
		for (const s of due) {
			// A schedule saved before `untaggedImages` existed has no such key; it reads as off.
			const targets = readStoredTargets(s.targets);
			const scheduledFor = s.nextRunAt ?? now;
			let next: Date | null = null;
			let invalid = false;
			try {
				next = nextRunAfter(s.cron, now);
			} catch {
				invalid = true;
			}
			await tx
				.update(nodeCleanupSchedule)
				.set({
					lastRunAt: now,
					nextRunAt: next,
					enabled: !invalid && next !== null,
					updatedAt: now,
				})
				.where(eq(nodeCleanupSchedule.id, s.id));

			const record = async (status: "running" | "skipped", reason: string | null) => {
				const id = newId("cln");
				await tx.insert(nodeCleanupRun).values({
					id,
					organizationId: s.organizationId,
					nodeId: s.nodeId,
					scheduleId: s.id,
					status,
					trigger: "schedule",
					targets,
					error: reason,
					startedAt: now,
					finishedAt: status === "skipped" ? now : null,
					createdBy: null,
				});
				return id;
			};

			if (invalid) {
				await record(
					"skipped",
					"The schedule was disabled because its cron expression is no longer valid.",
				);
				continue;
			}
			if (now.getTime() - scheduledFor.getTime() > this.opts.missedGraceMs) {
				await record(
					"skipped",
					`Missed the run scheduled for ${scheduledFor.toISOString()}: the control plane was not running.`,
				);
				continue;
			}
			if (await hasActiveCleanup(tx, s.nodeId, now)) {
				await record("skipped", "Skipped: the previous cleanup is still running.");
				continue;
			}
			const target = (await tx.select().from(node).where(eq(node.id, s.nodeId)).limit(1))[0];
			if (!target || target.revokedAt) {
				await record("skipped", "Skipped: the node was removed or revoked.");
				continue;
			}
			if (!this.rt.hub().isOnline(s.nodeId)) {
				await record("skipped", "Skipped: the node was offline.");
				continue;
			}
			const id = await record("running", null);
			await appendAudit(tx, {
				organizationId: s.organizationId,
				actorType: "system",
				actorLabel: "cleanup-scheduler",
				action: "node.cleanup_run",
				resourceType: "node",
				resourceId: s.nodeId,
				resourceName: target.name,
				metadata: { trigger: "schedule", runId: id, scheduleId: s.id, targets },
			});
			started.push({
				id,
				organizationId: s.organizationId,
				nodeId: s.nodeId,
				targets,
				// A schedule with unused volumes among its targets could only be saved with an explicit confirmation.
				confirm: targets.unusedVolumes,
				trigger: "schedule",
			});
		}
		return started;
	}
}
