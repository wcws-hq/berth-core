import { appendAudit, type Database, type DbOrTx, schedule, scheduleRun, type Tx } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	type AgentHub,
	AppError,
	EXEC_OUTPUT_MAX_BYTES,
	ExecResultSchema,
	newId,
	WorkloadStatusSchema,
} from "@wcws/shared";
import { and, desc, eq, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { publishPlatformEvent } from "../../events";
import { loadServiceContext, type ServiceContext, workloadRef } from "../deploy/context";
import { commandArgv } from "./command";

const log = getLogger("schedule");

export type ScheduleRuntime = { db: Database; hub: () => AgentHub; now: () => Date };

type ScheduleRow = typeof schedule.$inferSelect;
type RunRow = typeof scheduleRun.$inferSelect;
export type RunRef = Pick<RunRow, "id" | "organizationId" | "scheduleId" | "serviceId">;

/** A run keeps its row this many minutes past the command's timeout before it is considered abandoned. */
const STALE_MARGIN_SEC = 180;
const KEEP_RUNS_PER_SCHEDULE = 50;
const KEEP_RUN_DAYS = 30;
const MAX_ERROR_LENGTH = 500;
/** The control plane waits this long past the agent's own timeout so the agent's answer wins. */
const HUB_GRACE_MS = 30_000;

const inflight = new Set<Promise<void>>();

/** Wait for runs started in the background: tests and graceful shutdown. */
export async function settleRuns(): Promise<void> {
	while (inflight.size > 0) await Promise.allSettled([...inflight]);
}

const failureMessage = (e: unknown): string =>
	scrubString(e instanceof Error ? e.message : String(e)).slice(0, MAX_ERROR_LENGTH);

/** Why a run must not start, or null. Needs no node, so a stopped service costs nothing to refuse. */
export function skipReason(ctx: ServiceContext): string | null {
	if (ctx.svc.desiredState === "stopped") {
		return "Skipped: the service is stopped. Start it to run its schedules.";
	}
	return null;
}

/* ------------------------------------------------------------ run records */

/** A run still `running` past its command's timeout plus a margin was abandoned (restart, lost result). */
export async function reapStaleRuns(db: DbOrTx, now: Date): Promise<number> {
	const interrupted =
		"Interrupted: the control plane stopped or lost contact before the node reported a result.";
	const reaped = await db
		.update(scheduleRun)
		.set({ status: "failed", error: interrupted, finishedAt: now })
		.where(
			and(
				eq(scheduleRun.status, "running"),
				sql`${scheduleRun.startedAt} < ${now.toISOString()}::timestamptz - make_interval(secs => (select s.timeout_sec from schedule s where s.id = ${scheduleRun.scheduleId}) + ${STALE_MARGIN_SEC}::int)`,
			),
		)
		.returning({
			id: scheduleRun.id,
			organizationId: scheduleRun.organizationId,
			scheduleId: scheduleRun.scheduleId,
			serviceId: scheduleRun.serviceId,
		});
	for (const r of reaped) {
		publishPlatformEvent({
			kind: "schedule.failed",
			organizationId: r.organizationId,
			serviceId: r.serviceId,
			scheduleId: r.scheduleId,
			runId: r.id,
			error: interrupted,
			at: now.toISOString(),
		});
	}
	return reaped.length;
}

export async function hasActiveRun(db: DbOrTx, scheduleId: string): Promise<boolean> {
	const rows = await db
		.select({ id: scheduleRun.id })
		.from(scheduleRun)
		.where(and(eq(scheduleRun.scheduleId, scheduleId), eq(scheduleRun.status, "running")))
		.limit(1);
	return rows.length > 0;
}

/** Insert a run row. `skipped` rows are born finished. */
export async function insertRun(
	tx: Tx,
	s: Pick<ScheduleRow, "id" | "organizationId" | "serviceId">,
	opts: {
		status: "running" | "skipped";
		trigger: "schedule" | "manual";
		now: Date;
		scheduledFor: Date | null;
		reason: string | null;
		createdBy: string | null;
	},
): Promise<RunRow> {
	const [row] = await tx
		.insert(scheduleRun)
		.values({
			id: newId("srn"),
			organizationId: s.organizationId,
			scheduleId: s.id,
			serviceId: s.serviceId,
			status: opts.status,
			trigger: opts.trigger,
			scheduledFor: opts.scheduledFor,
			error: opts.reason,
			startedAt: opts.now,
			finishedAt: opts.status === "skipped" ? opts.now : null,
			createdBy: opts.createdBy,
		})
		.returning();
	if (!row) throw new Error("insert returned no row");
	return row;
}

type Outcome =
	| {
			status: "succeeded";
			exitCode: number;
			durationMs: number;
			output: string;
			truncated: boolean;
	  }
	| {
			status: "failed";
			error: string;
			exitCode: number | null;
			durationMs: number | null;
			output: string | null;
			truncated: boolean;
	  }
	| { status: "skipped"; error: string };

async function finishRun(rt: ScheduleRuntime, run: RunRef, outcome: Outcome): Promise<void> {
	const finishedAt = rt.now();
	await rt.db
		.update(scheduleRun)
		.set(
			outcome.status === "skipped"
				? { status: "skipped", error: outcome.error, finishedAt }
				: outcome.status === "succeeded"
					? {
							status: "succeeded",
							error: null,
							exitCode: outcome.exitCode,
							durationMs: outcome.durationMs,
							outputTail: outcome.output,
							outputTruncated: outcome.truncated,
							finishedAt,
						}
					: {
							status: "failed",
							error: outcome.error,
							exitCode: outcome.exitCode,
							durationMs: outcome.durationMs,
							outputTail: outcome.output,
							outputTruncated: outcome.truncated,
							finishedAt,
						},
		)
		.where(and(eq(scheduleRun.id, run.id), eq(scheduleRun.organizationId, run.organizationId)));
	if (outcome.status !== "failed") return;
	publishPlatformEvent({
		kind: "schedule.failed",
		organizationId: run.organizationId,
		serviceId: run.serviceId,
		scheduleId: run.scheduleId,
		runId: run.id,
		error: outcome.error,
		at: finishedAt.toISOString(),
	});
	await appendAudit(rt.db, {
		organizationId: run.organizationId,
		actorType: "system",
		actorLabel: "schedule-scheduler",
		action: "schedule.run",
		resourceType: "service",
		resourceId: run.serviceId,
		metadata: { runId: run.id, scheduleId: run.scheduleId, outcome: "failed" },
	}).catch((err: unknown) => log.error({ err, runId: run.id }, "auditing a failed run failed"));
}

/** Cap and scrub command output a second time: the control plane does not take the node's word for it. */
const cleanOutput = (text: string): string => {
	const scrubbed = scrubString(text);
	return scrubbed.length > EXEC_OUTPUT_MAX_BYTES
		? scrubbed.slice(scrubbed.length - EXEC_OUTPUT_MAX_BYTES)
		: scrubbed;
};

async function workloadPhase(
	rt: ScheduleRuntime,
	ctx: ServiceContext,
	nodeId: string,
): Promise<string | null> {
	try {
		const data = await rt
			.hub()
			.call(nodeId, { kind: "workload.status", refs: [workloadRef(ctx)] }, { timeoutMs: 15_000 });
		const parsed = z.array(WorkloadStatusSchema).safeParse(data);
		return parsed.success
			? (parsed.data.find((s) => s.workloadId === ctx.svc.id)?.phase ?? "missing")
			: null;
	} catch (e) {
		if (e instanceof AppError && e.code === "AGENT_OFFLINE") throw e;
		// A status that cannot be read is not a reason to skip: the exec itself will say what is wrong.
		return null;
	}
}

async function runOnNode(rt: ScheduleRuntime, run: RunRef): Promise<Outcome> {
	const s = (
		await rt.db
			.select()
			.from(schedule)
			.where(and(eq(schedule.id, run.scheduleId), eq(schedule.organizationId, run.organizationId)))
			.limit(1)
	)[0];
	if (!s) throw new AppError("NOT_FOUND", "The schedule was deleted.");
	const ctx = await loadServiceContext(rt.db, s.serviceId);
	if (ctx.organizationId !== run.organizationId)
		throw new AppError("NOT_FOUND", "Service not found");
	const reason = skipReason(ctx);
	if (reason) return { status: "skipped", error: reason };
	const nodeId = ctx.svc.nodeId ?? ctx.svc.spec.nodeId;
	if (!rt.hub().isOnline(nodeId)) throw new AppError("AGENT_OFFLINE", "The node is offline.");

	const phase = await workloadPhase(rt, ctx, nodeId);
	if (phase !== null && phase !== "running" && phase !== "degraded") {
		return {
			status: "skipped",
			error: `Skipped: the workload is ${phase === "missing" ? "not deployed" : phase}, not running.`,
		};
	}

	const data = await rt.hub().call(
		nodeId,
		{
			kind: "workload.exec",
			ref: workloadRef(ctx),
			command: commandArgv(s),
			timeoutSec: s.timeoutSec,
		},
		{ timeoutMs: s.timeoutSec * 1000 + HUB_GRACE_MS },
	);
	const result = ExecResultSchema.safeParse(data);
	if (!result.success)
		throw new AppError("RUNTIME_ERROR", "The node returned an unreadable result.");
	const r = result.data;
	const output = cleanOutput(r.outputTail);
	if (r.timedOut) {
		return {
			status: "failed",
			error: `Timed out after ${s.timeoutSec}s.`,
			exitCode: r.exitCode,
			durationMs: r.durationMs,
			output,
			truncated: r.truncated,
		};
	}
	if (r.exitCode !== 0) {
		return {
			status: "failed",
			error: `Exited with code ${r.exitCode}.`,
			exitCode: r.exitCode,
			durationMs: r.durationMs,
			output,
			truncated: r.truncated,
		};
	}
	return {
		status: "succeeded",
		exitCode: 0,
		durationMs: r.durationMs,
		output,
		truncated: r.truncated,
	};
}

/**
 * Execute a run that already has its `schedule_run` row (status `running`): send the command into the
 * workload, record the outcome, announce failures and prune old history. Never rejects.
 */
export function executeRun(rt: ScheduleRuntime, run: RunRef): Promise<void> {
	const work = (async () => {
		let outcome: Outcome;
		try {
			outcome = await runOnNode(rt, run);
		} catch (e) {
			if (e instanceof AppError) log.warn({ runId: run.id, code: e.code }, "schedule run failed");
			else log.error({ err: e, runId: run.id }, "schedule run failed");
			outcome = {
				status: "failed",
				error: failureMessage(e),
				exitCode: null,
				durationMs: null,
				output: null,
				truncated: false,
			};
		}
		await finishRun(rt, run, outcome).catch((err: unknown) =>
			log.error({ err, runId: run.id }, "recording a schedule run failed"),
		);
		await pruneRuns(rt.db, run.scheduleId, rt.now()).catch((err: unknown) =>
			log.error({ err, scheduleId: run.scheduleId }, "pruning schedule runs failed"),
		);
	})().finally(() => inflight.delete(work));
	inflight.add(work);
	return work;
}

/** Keep the newest runs of a schedule and drop what is older than the retention window. */
async function pruneRuns(db: DbOrTx, scheduleId: string, now: Date): Promise<void> {
	const newest = await db
		.select({ id: scheduleRun.id })
		.from(scheduleRun)
		.where(eq(scheduleRun.scheduleId, scheduleId))
		.orderBy(desc(scheduleRun.startedAt), desc(scheduleRun.id))
		.limit(KEEP_RUNS_PER_SCHEDULE);
	const cutoff = new Date(now.getTime() - KEEP_RUN_DAYS * 86_400_000);
	await db.delete(scheduleRun).where(
		and(
			eq(scheduleRun.scheduleId, scheduleId),
			ne(scheduleRun.status, "running"),
			or(
				newest.length === 0
					? undefined
					: notInArray(
							scheduleRun.id,
							newest.map((r) => r.id),
						),
				lt(scheduleRun.startedAt, cutoff),
			),
		),
	);
}
