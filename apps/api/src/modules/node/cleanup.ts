import {
	appendAudit,
	type CleanupRunTrigger,
	type CleanupSummary,
	type Database,
	type DbOrTx,
	node,
	nodeCleanupRun,
	nodeCleanupSchedule,
} from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	type AgentHub,
	AppError,
	anyPruneTarget,
	NodeResourcesSchema,
	newId,
	PruneResultSchema,
	type PruneTargets,
	PruneTargetsSchema,
	readStoredTargets,
} from "@wcws/shared";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { z } from "zod";
import { publishPlatformEvent } from "../../events";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { nextRunAfter, validateCron } from "../backup/cron";
import { getAgentHub } from "../gateway/hub";

const log = getLogger("node.cleanup");

/** The agent gives a prune thirty minutes; the hub waits a minute longer so the agent's own error wins. */
const PRUNE_OP_TIMEOUT_MS = 30 * 60_000 + 60_000;
const DRY_RUN_TIMEOUT_MS = 2 * 60_000;
const RESOURCES_TIMEOUT_MS = 2 * 60_000 + 10_000;
/** A run still `running` after the longest possible agent operation was abandoned (restart, lost result). */
const STALE_CLEANUP_MS = PRUNE_OP_TIMEOUT_MS + 5 * 60_000;
/** History kept per node. */
const HISTORY_KEEP = 50;
const MAX_ERROR_LENGTH = 1000;
/** Cleanups are cheap to ask for and expensive to run; nothing may fire more often than this. */
const CLEANUP_CRON_LIMITS = { minIntervalMs: 60 * 60_000, noun: "Cleanups" };

export type CleanupRuntime = { db: Database; hub: () => AgentHub; now: () => Date };

export const runtimeOf = (ctx: Pick<OrgContext, "deps">): CleanupRuntime => ({
	db: ctx.deps.db,
	hub: getAgentHub,
	now: () => new Date(),
});

const failureMessage = (e: unknown): string =>
	scrubString(e instanceof Error ? e.message : String(e)).slice(0, MAX_ERROR_LENGTH);

/* ----------------------------------------------------------------- input */

export const NodeId = z.object({ id: z.string().min(1).max(64) });

export const PruneInput = z.object({
	id: z.string().min(1).max(64),
	targets: PruneTargetsSchema,
	/** List what would be removed and remove nothing. */
	dryRun: z.boolean().default(false),
	/** Required to remove unused volumes, which deletes data nothing is using right now. */
	confirm: z.boolean().default(false),
});
export type PruneInput = z.infer<typeof PruneInput>;

export const CleanupScheduleInput = z.object({
	id: z.string().min(1).max(64),
	cron: z.string().trim().min(1).max(100),
	targets: PruneTargetsSchema,
	enabled: z.boolean().default(true),
	/** Required when the targets include unused volumes. */
	confirm: z.boolean().default(false),
});
export type CleanupScheduleInput = z.infer<typeof CleanupScheduleInput>;

type NodeRow = typeof node.$inferSelect;

/** What a node can be asked to prune: a Docker node, with at least one target, and the guards the agent repeats. */
function assertPrunable(row: NodeRow, targets: PruneTargets, confirmed: boolean): void {
	if (row.runtime !== "docker") {
		throw new AppError(
			"BAD_REQUEST",
			"Cleanup is only available on Docker nodes. Kubernetes clusters garbage-collect images and containers themselves.",
		);
	}
	if (!anyPruneTarget(targets)) {
		throw new AppError("BAD_REQUEST", "Choose at least one kind of resource to clean up.");
	}
	if (targets.unusedVolumes && !confirmed) {
		throw new AppError(
			"BAD_REQUEST",
			"Removing unused volumes deletes data that nothing uses right now. Confirm it explicitly.",
		);
	}
	if (targets.buildCache && !row.capabilities.includes("build")) {
		throw new AppError(
			"BAD_REQUEST",
			"This node does not build images, so it has no build cache to clean up.",
		);
	}
}

/* ------------------------------------------------------------- resources */

export async function nodeResources(ctx: OrgContext, id: string) {
	const row = found(await ctx.repo.selectOne(node, eq(node.id, id)), "Node");
	const hub = getAgentHub();
	if (!hub.isOnline(row.id)) throw new AppError("AGENT_OFFLINE", "The node is offline.");
	const data = await hub.call(
		row.id,
		{ kind: "node.resources" },
		{ timeoutMs: RESOURCES_TIMEOUT_MS },
	);
	const parsed = NodeResourcesSchema.safeParse(data);
	if (!parsed.success) {
		throw new AppError("RUNTIME_ERROR", "The node returned an unreadable resource list.");
	}
	return parsed.data;
}

/* -------------------------------------------------------------- runs */

const toRunDto = (r: typeof nodeCleanupRun.$inferSelect) => ({
	id: r.id,
	nodeId: r.nodeId,
	scheduleId: r.scheduleId,
	status: r.status,
	trigger: r.trigger,
	targets: readStoredTargets(r.targets),
	reclaimedBytes: r.reclaimedBytes,
	summary: r.summary,
	error: r.error,
	startedAt: iso(r.startedAt),
	finishedAt: r.finishedAt ? iso(r.finishedAt) : null,
});

export async function listCleanupRuns(ctx: OrgContext, input: PageInput & { id: string }) {
	const row = found(await ctx.repo.selectOne(node, eq(node.id, input.id)), "Node");
	const rows = await ctx.repo.query(nodeCleanupRun, {
		where: [
			eq(nodeCleanupRun.nodeId, row.id),
			keysetBefore(nodeCleanupRun.startedAt, nodeCleanupRun.id, input.cursor),
		],
		orderBy: [desc(nodeCleanupRun.startedAt), desc(nodeCleanupRun.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.startedAt, r.id));
	return { items: page.items.map(toRunDto), nextCursor: page.nextCursor };
}

/** True while a cleanup of this node is still running (rows older than the agent's timeout do not count). */
export async function hasActiveCleanup(
	db: DbOrTx,
	nodeId: string,
	now = new Date(),
): Promise<boolean> {
	const rows = await db
		.select({ id: nodeCleanupRun.id })
		.from(nodeCleanupRun)
		.where(
			and(
				eq(nodeCleanupRun.nodeId, nodeId),
				eq(nodeCleanupRun.status, "running"),
				gt(nodeCleanupRun.startedAt, new Date(now.getTime() - STALE_CLEANUP_MS)),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** Fail cleanups that can no longer be alive: the API restarted or the result was lost. */
export async function reapStaleCleanups(db: DbOrTx, now = new Date()): Promise<number> {
	const reaped = await db
		.update(nodeCleanupRun)
		.set({
			status: "failed",
			error:
				"Interrupted: the control plane stopped or lost contact before the node reported a result.",
			finishedAt: now,
		})
		.where(
			and(
				eq(nodeCleanupRun.status, "running"),
				lt(nodeCleanupRun.startedAt, new Date(now.getTime() - STALE_CLEANUP_MS)),
			),
		)
		.returning({
			id: nodeCleanupRun.id,
			organizationId: nodeCleanupRun.organizationId,
			nodeId: nodeCleanupRun.nodeId,
		});
	for (const r of reaped) {
		publishPlatformEvent({
			kind: "cleanup.failed",
			organizationId: r.organizationId,
			nodeId: r.nodeId,
			runId: r.id,
			reclaimedBytes: null,
			error: "Interrupted",
			at: now.toISOString(),
		});
	}
	return reaped.length;
}

export type RunRef = {
	id: string;
	organizationId: string;
	nodeId: string;
	targets: PruneTargets;
	/** What the agent is told: true only for a schedule saved with an explicit confirmation, or a confirmed manual run. */
	confirm: boolean;
	trigger: CleanupRunTrigger;
};

const inflight = new Set<Promise<void>>();

/** Wait for background cleanups to finish: tests and graceful shutdown. */
export async function settleCleanups(): Promise<void> {
	while (inflight.size > 0) await Promise.allSettled([...inflight]);
}

async function finishRun(
	rt: CleanupRuntime,
	run: RunRef,
	outcome:
		| { status: "succeeded"; reclaimedBytes: number; summary: CleanupSummary }
		| { status: "failed"; error: string },
): Promise<void> {
	const finishedAt = rt.now();
	await rt.db
		.update(nodeCleanupRun)
		.set(
			outcome.status === "succeeded"
				? {
						status: "succeeded",
						reclaimedBytes: outcome.reclaimedBytes,
						summary: outcome.summary,
						error: null,
						finishedAt,
					}
				: { status: "failed", error: outcome.error, finishedAt },
		)
		.where(
			and(eq(nodeCleanupRun.id, run.id), eq(nodeCleanupRun.organizationId, run.organizationId)),
		);
	publishPlatformEvent({
		kind: outcome.status === "succeeded" ? "cleanup.completed" : "cleanup.failed",
		organizationId: run.organizationId,
		nodeId: run.nodeId,
		runId: run.id,
		reclaimedBytes: outcome.status === "succeeded" ? outcome.reclaimedBytes : null,
		error: outcome.status === "failed" ? outcome.error : null,
		at: finishedAt.toISOString(),
	});
	await appendAudit(rt.db, {
		organizationId: run.organizationId,
		actorType: "system",
		actorLabel: run.trigger === "schedule" ? "cleanup-scheduler" : "cleanup",
		action: "node.prune",
		resourceType: "node",
		resourceId: run.nodeId,
		metadata:
			outcome.status === "succeeded"
				? {
						phase: "finished",
						runId: run.id,
						trigger: run.trigger,
						reclaimedBytes: outcome.reclaimedBytes,
						...outcome.summary,
					}
				: { phase: "failed", runId: run.id, trigger: run.trigger, error: outcome.error },
	});
	// Keep the newest HISTORY_KEEP runs of the node.
	const old = await rt.db
		.select({ id: nodeCleanupRun.id })
		.from(nodeCleanupRun)
		.where(eq(nodeCleanupRun.nodeId, run.nodeId))
		.orderBy(desc(nodeCleanupRun.startedAt), desc(nodeCleanupRun.id))
		.offset(HISTORY_KEEP);
	for (const r of old) await rt.db.delete(nodeCleanupRun).where(eq(nodeCleanupRun.id, r.id));
}

/**
 * Send the prune to the node and record the outcome on the run row, announce it on the event bus and audit it.
 * Never rejects: failures end up on the row. Tracked for shutdown and tests.
 */
export function executeCleanup(rt: CleanupRuntime, run: RunRef): Promise<void> {
	const work = (async () => {
		try {
			const data = await rt
				.hub()
				.call(
					run.nodeId,
					{ kind: "node.prune", targets: run.targets, dryRun: false, confirm: run.confirm },
					{ timeoutMs: PRUNE_OP_TIMEOUT_MS },
				);
			const parsed = PruneResultSchema.safeParse(data);
			if (!parsed.success) {
				throw new AppError("RUNTIME_ERROR", "The node returned an unreadable cleanup result.");
			}
			const r = parsed.data;
			await finishRun(rt, run, {
				status: "succeeded",
				reclaimedBytes: r.reclaimedBytes,
				summary: {
					images: r.images.length,
					containers: r.containers.length,
					volumes: r.volumes.length,
					buildCacheRecords: r.buildCache?.records ?? 0,
					failed: r.failed.length,
					measured: r.measured,
					...(r.measuredNote ? { measuredNote: r.measuredNote } : {}),
				},
			});
		} catch (e) {
			if (!(e instanceof AppError)) log.error({ err: e, runId: run.id }, "cleanup failed");
			else log.warn({ runId: run.id, code: e.code }, "cleanup failed");
			await finishRun(rt, run, { status: "failed", error: failureMessage(e) }).catch(
				(err: unknown) => log.error({ err, runId: run.id }, "recording a failed cleanup failed"),
			);
		}
	})().finally(() => inflight.delete(work));
	inflight.add(work);
	return work;
}

/**
 * Prune a node now. A dry run asks the node what would be removed and answers at once. A real run records a
 * history row and the audit entry, returns, and finishes in the background; the run row says how it ended.
 */
export async function pruneNode(ctx: OrgContext, input: PruneInput) {
	const row = found(await ctx.repo.selectOne(node, eq(node.id, input.id)), "Node");
	assertPrunable(row, input.targets, input.confirm || input.dryRun);
	const rt = runtimeOf(ctx);
	if (!rt.hub().isOnline(row.id)) throw new AppError("AGENT_OFFLINE", "The node is offline.");
	if (input.dryRun) {
		const data = await rt
			.hub()
			.call(
				row.id,
				{ kind: "node.prune", targets: input.targets, dryRun: true, confirm: false },
				{ timeoutMs: DRY_RUN_TIMEOUT_MS },
			);
		const parsed = PruneResultSchema.safeParse(data);
		if (!parsed.success) {
			throw new AppError("RUNTIME_ERROR", "The node returned an unreadable cleanup preview.");
		}
		return { runId: null, preview: parsed.data };
	}
	if (await hasActiveCleanup(ctx.deps.db, row.id)) {
		throw new AppError("CONFLICT", "A cleanup of this node is already running.");
	}
	const run = await ctx.withTx(async (tx, repo) => {
		const created = await repo.insert(nodeCleanupRun, {
			id: newId("cln"),
			nodeId: row.id,
			scheduleId: null,
			status: "running",
			trigger: "manual",
			targets: input.targets,
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "node.prune",
				resourceType: "node",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { phase: "started", runId: created.id, targets: input.targets },
			},
			tx,
		);
		return created;
	});
	void executeCleanup(rt, {
		id: run.id,
		organizationId: ctx.org.orgId,
		nodeId: row.id,
		targets: input.targets,
		confirm: input.confirm,
		trigger: "manual",
	});
	return { runId: run.id, preview: null };
}

/* ------------------------------------------------------------ schedule */

const toScheduleDto = (r: typeof nodeCleanupSchedule.$inferSelect) => ({
	id: r.id,
	nodeId: r.nodeId,
	cron: r.cron,
	targets: readStoredTargets(r.targets),
	enabled: r.enabled,
	lastRunAt: r.lastRunAt ? iso(r.lastRunAt) : null,
	nextRunAt: r.nextRunAt ? iso(r.nextRunAt) : null,
	updatedAt: iso(r.updatedAt),
});

export async function getCleanupSchedule(ctx: OrgContext, id: string) {
	const row = found(await ctx.repo.selectOne(node, eq(node.id, id)), "Node");
	const schedule = await ctx.repo.selectOne(
		nodeCleanupSchedule,
		eq(nodeCleanupSchedule.nodeId, row.id),
	);
	return schedule ? toScheduleDto(schedule) : null;
}

export function upsertCleanupSchedule(ctx: OrgContext, input: CleanupScheduleInput) {
	const cron = validateCron(input.cron, new Date(), CLEANUP_CRON_LIMITS);
	return ctx.withTx(async (tx, repo) => {
		const row = found(await repo.selectOne(node, eq(node.id, input.id)), "Node");
		assertPrunable(row, input.targets, input.confirm);
		const existing = await repo.selectOne(
			nodeCleanupSchedule,
			eq(nodeCleanupSchedule.nodeId, row.id),
		);
		const now = new Date();
		const values = {
			cron,
			targets: input.targets,
			enabled: input.enabled,
			nextRunAt: input.enabled ? nextRunAfter(cron, now) : null,
			updatedAt: now,
		};
		let saved: typeof nodeCleanupSchedule.$inferSelect;
		if (existing) {
			const [updated] = await repo.update(
				nodeCleanupSchedule,
				values,
				eq(nodeCleanupSchedule.id, existing.id),
			);
			saved = found(updated, "Cleanup schedule");
		} else {
			saved = await repo.insert(nodeCleanupSchedule, {
				id: newId("cls"),
				nodeId: row.id,
				createdBy: ctx.user.id,
				...values,
			});
		}
		await audit.record(
			ctx,
			{
				action: "node.cleanup_update",
				resourceType: "node",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { cron, targets: input.targets, enabled: input.enabled },
			},
			tx,
		);
		return toScheduleDto(saved);
	});
}

export function deleteCleanupSchedule(ctx: OrgContext, id: string) {
	return ctx.withTx(async (tx, repo) => {
		const row = found(await repo.selectOne(node, eq(node.id, id)), "Node");
		const [removed] = await repo.remove(
			nodeCleanupSchedule,
			eq(nodeCleanupSchedule.nodeId, row.id),
		);
		found(removed, "Cleanup schedule");
		await audit.record(
			ctx,
			{
				action: "node.cleanup_update",
				resourceType: "node",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { removed: true },
			},
			tx,
		);
		return { ok: true as const };
	});
}
