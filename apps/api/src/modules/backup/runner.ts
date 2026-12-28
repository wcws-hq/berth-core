import type { Keyring } from "@wcws/crypto";
import {
	appendAudit,
	backupRun,
	backupSchedule,
	backupTarget,
	type Database,
	type DbOrTx,
} from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import { type AgentHub, AppError, type Op, type WorkloadRef } from "@wcws/shared";
import { and, desc, eq, gt, isNotNull, lt, ne, or } from "drizzle-orm";
import { z } from "zod";
import { passwordSecretNames, readSecretValue } from "../database/service";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { ensureOrgKey } from "./age";
import { resolveDestination } from "./destination";
import { publishBackupEvent } from "./events";

const log = getLogger("backup");

export type BackupRuntime = { db: Database; keyring: Keyring; hub: () => AgentHub };

/** The agent gives a dump six hours; the hub waits a minute longer so the agent's own error wins. */
const BACKUP_OP_TIMEOUT_MS = 6 * 60 * 60_000 + 60_000;
const OBJECT_OP_TIMEOUT_MS = 2 * 60_000 + 10_000;
/** A run still `running` after the longest possible agent operation was abandoned (restart, lost result). */
export const STALE_RUN_MS = BACKUP_OP_TIMEOUT_MS + 5 * 60_000;
/** Failed and missed run rows are kept this long (successful ones follow the schedule's retention). */
const FAILED_RUN_KEEP_MS = 30 * 86_400_000;
const MAX_ERROR_LENGTH = 1000;

const RunResultSchema = z.object({
	objectKey: z.string().min(1).max(1024),
	sizeBytes: z.number().int().min(0),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export type BackupKind = "database" | "volume";

/** `org/project/env/name/`: every backup object of a service lives under this prefix. */
const objectPrefixFor = (ref: WorkloadRef): string =>
	`${ref.orgSlug}/${ref.projectSlug}/${ref.environmentSlug}/${ref.name}/`;

/**
 * An object key reported by a node (or read back from a row) is only trusted when it is an encrypted
 * file of the right shape under the service's own prefix, so a node cannot point a later delete or
 * restore at another service's object: a database dump is `<prefix><file>.age` directly under the
 * prefix; a volume archive is `<prefix>volumes/<volume>/<file>.tar.age` for the volume it was made from.
 */
export function assertObjectKeyBelongs(
	ref: WorkloadRef,
	objectKey: string,
	volume: string | null = null,
): void {
	const prefix =
		volume === null ? objectPrefixFor(ref) : `${objectPrefixFor(ref)}volumes/${volume}/`;
	const file = objectKey.startsWith(prefix) ? objectKey.slice(prefix.length) : null;
	const shape =
		volume === null
			? /^[A-Za-z0-9][A-Za-z0-9._-]*\.age$/
			: /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.age$/;
	if (file === null || !shape.test(file) || file.includes("..")) {
		throw new AppError(
			"RUNTIME_ERROR",
			volume === null
				? "The backup object is not stored under this database's own path."
				: "The backup object is not stored under this volume's own path.",
		);
	}
}

const failureMessage = (e: unknown): string => {
	const raw = e instanceof Error ? e.message : String(e);
	return scrubString(raw).slice(0, MAX_ERROR_LENGTH);
};

/* ---------------------------------------------------- database access */

export type DatabaseAccess = {
	organizationId: string;
	serviceId: string;
	serviceName: string;
	environmentId: string;
	nodeId: string;
	ref: WorkloadRef;
	db: {
		engine: "postgres" | "mysql" | "mariadb" | "mongo";
		databaseName: string;
		username: string;
		password: string;
	};
};

/** What a node needs to dump or restore one database. The password is decrypted here and only here. */
export async function loadDatabaseAccess(
	rt: BackupRuntime,
	organizationId: string,
	serviceId: string,
): Promise<DatabaseAccess> {
	const ctx = await loadServiceContext(rt.db, serviceId);
	if (ctx.organizationId !== organizationId) throw new AppError("NOT_FOUND", "Database not found");
	const descriptor = ctx.svc.spec.database;
	if (!descriptor) throw new AppError("NOT_FOUND", "Database not found");
	if (descriptor.engine === "redis") {
		throw new AppError(
			"BAD_REQUEST",
			"Backups are not supported for Redis. Use its own persistence (RDB/AOF) instead.",
		);
	}
	const password = await readSecretValue(
		rt.db,
		rt.keyring,
		organizationId,
		ctx.svc.environmentId,
		passwordSecretNames(ctx.svc).password,
	);
	return {
		organizationId,
		serviceId,
		serviceName: ctx.svc.name,
		environmentId: ctx.svc.environmentId,
		nodeId: ctx.svc.nodeId ?? ctx.svc.spec.nodeId,
		ref: workloadRef(ctx),
		db: {
			engine: descriptor.engine,
			databaseName: descriptor.databaseName,
			username: descriptor.username,
			password,
		},
	};
}

export type VolumeAccess = {
	organizationId: string;
	serviceId: string;
	serviceName: string;
	nodeId: string;
	ref: WorkloadRef;
	volume: { name: string; mountPath: string };
};

/** What a node needs to archive or restore one volume of a service. Any service with a declared volume qualifies. */
export async function loadVolumeAccess(
	db: Database,
	organizationId: string,
	serviceId: string,
	volumeName: string,
): Promise<VolumeAccess> {
	const ctx = await loadServiceContext(db, serviceId);
	if (ctx.organizationId !== organizationId) throw new AppError("NOT_FOUND", "Service not found");
	const volume = ctx.svc.spec.volumes.find((v) => v.name === volumeName);
	if (!volume) {
		throw new AppError("BAD_REQUEST", `The service has no volume named "${volumeName}".`);
	}
	return {
		organizationId,
		serviceId,
		serviceName: ctx.svc.name,
		nodeId: ctx.svc.nodeId ?? ctx.svc.spec.nodeId,
		ref: workloadRef(ctx),
		volume: { name: volume.name, mountPath: volume.mountPath },
	};
}

export async function loadTarget(db: DbOrTx, organizationId: string, targetId: string) {
	const row = (
		await db
			.select()
			.from(backupTarget)
			.where(and(eq(backupTarget.id, targetId), eq(backupTarget.organizationId, organizationId)))
			.limit(1)
	)[0];
	if (!row) throw new AppError("NOT_FOUND", "Backup destination not found");
	return row;
}

/* ----------------------------------------------------------- runs */

type RunRef = {
	id: string;
	organizationId: string;
	serviceId: string;
	targetId: string | null;
	scheduleId: string | null;
	kind: BackupKind;
	/** The spec volume of a `volume` run; null for databases. */
	volumeName: string | null;
};

const inflight = new Set<Promise<void>>();

/** Wait for background backups to finish: tests and graceful shutdown. */
export async function settleBackups(): Promise<void> {
	while (inflight.size > 0) await Promise.allSettled([...inflight]);
}

async function finishRun(
	rt: BackupRuntime,
	run: RunRef,
	outcome:
		| { status: "succeeded"; objectKey: string; sizeBytes: number; sha256: string }
		| { status: "failed"; error: string },
): Promise<void> {
	const finishedAt = new Date();
	await rt.db
		.update(backupRun)
		.set(
			outcome.status === "succeeded"
				? {
						status: "succeeded",
						objectKey: outcome.objectKey,
						sizeBytes: outcome.sizeBytes,
						sha256: outcome.sha256,
						error: null,
						finishedAt,
					}
				: { status: "failed", error: outcome.error, finishedAt },
		)
		.where(and(eq(backupRun.id, run.id), eq(backupRun.organizationId, run.organizationId)));
	publishBackupEvent({
		organizationId: run.organizationId,
		kind: "backup",
		runId: run.id,
		serviceId: run.serviceId,
		volume: run.volumeName,
		status: outcome.status,
		error: outcome.status === "failed" ? outcome.error : null,
		at: finishedAt.toISOString(),
	});
}

async function runOnNode(rt: BackupRuntime, run: RunRef): Promise<void> {
	if (!run.targetId) throw new AppError("NOT_FOUND", "The backup destination was deleted.");
	const [target, key] = await Promise.all([
		loadTarget(rt.db, run.organizationId, run.targetId),
		ensureOrgKey(rt.db, rt.keyring, run.organizationId),
	]);
	const destination = resolveDestination(rt.keyring, target);
	let nodeId: string;
	let ref: WorkloadRef;
	let op: Op;
	if (run.kind === "volume") {
		if (run.volumeName === null)
			throw new AppError("BAD_REQUEST", "The volume run names no volume.");
		const access = await loadVolumeAccess(rt.db, run.organizationId, run.serviceId, run.volumeName);
		nodeId = access.nodeId;
		ref = access.ref;
		op = {
			kind: "volume.backup",
			backupRunId: run.id,
			ref,
			volume: access.volume.name,
			mountPath: access.volume.mountPath,
			destination,
			ageRecipient: key.recipient,
		};
	} else {
		const access = await loadDatabaseAccess(rt, run.organizationId, run.serviceId);
		nodeId = access.nodeId;
		ref = access.ref;
		op = {
			kind: "backup.run",
			backupRunId: run.id,
			ref,
			db: access.db,
			destination,
			ageRecipient: key.recipient,
		};
	}
	const result = await rt.hub().call(nodeId, op, { timeoutMs: BACKUP_OP_TIMEOUT_MS });
	const parsed = RunResultSchema.safeParse(result);
	if (!parsed.success)
		throw new AppError("RUNTIME_ERROR", "The node returned an unreadable backup result.");
	assertObjectKeyBelongs(ref, parsed.data.objectKey, run.volumeName);
	await finishRun(rt, run, {
		status: "succeeded",
		objectKey: parsed.data.objectKey,
		sizeBytes: parsed.data.sizeBytes,
		sha256: parsed.data.sha256,
	});
}

/**
 * Execute a run that already has its `backup_run` row (status `running`): send the command, record
 * the outcome, then apply the schedule's retention. Never rejects; failures end up on the row.
 */
export function executeRun(rt: BackupRuntime, run: RunRef): Promise<void> {
	const work = (async () => {
		try {
			await runOnNode(rt, run);
		} catch (e) {
			if (!(e instanceof AppError)) log.error({ err: e, runId: run.id }, "backup run failed");
			else log.warn({ runId: run.id, code: e.code }, "backup run failed");
			await finishRun(rt, run, { status: "failed", error: failureMessage(e) }).catch(
				(err: unknown) => log.error({ err, runId: run.id }, "recording a failed backup failed"),
			);
			return;
		}
		if (run.scheduleId) {
			await applyRetention(rt, run.scheduleId).catch((err: unknown) =>
				log.error({ err, scheduleId: run.scheduleId }, "applying backup retention failed"),
			);
		}
	})().finally(() => inflight.delete(work));
	inflight.add(work);
	return work;
}

/* -------------------------------------------------- object removal */

/** Ask the service's node to delete one stored backup object. Resolves false when it was already gone. */
export async function deleteStoredObject(
	rt: BackupRuntime,
	run: {
		organizationId: string;
		serviceId: string;
		targetId: string | null;
		objectKey: string;
		volumeName: string | null;
	},
): Promise<boolean> {
	if (!run.targetId) throw new AppError("BAD_REQUEST", "The backup destination was deleted.");
	const ctx = await loadServiceContext(rt.db, run.serviceId);
	if (ctx.organizationId !== run.organizationId)
		throw new AppError("NOT_FOUND", "Service not found");
	assertObjectKeyBelongs(workloadRef(ctx), run.objectKey, run.volumeName);
	const target = await loadTarget(rt.db, run.organizationId, run.targetId);
	const data = await rt.hub().call(
		ctx.svc.nodeId ?? ctx.svc.spec.nodeId,
		{
			kind: "backup.delete",
			destination: resolveDestination(rt.keyring, target),
			objectKey: run.objectKey,
		},
		{ timeoutMs: OBJECT_OP_TIMEOUT_MS },
	);
	return z.object({ removed: z.boolean() }).safeParse(data).data?.removed ?? true;
}

export type ProbeOutcome = { ok: boolean; latencyMs: number | null; message: string };

/** Write, read back and delete a tiny object at a destination, from a node. */
export async function probeFromNode(
	rt: BackupRuntime,
	nodeId: string,
	organizationId: string,
	targetId: string,
): Promise<ProbeOutcome> {
	const target = await loadTarget(rt.db, organizationId, targetId);
	try {
		const data = await rt
			.hub()
			.call(
				nodeId,
				{ kind: "backup.probe", destination: resolveDestination(rt.keyring, target) },
				{ timeoutMs: OBJECT_OP_TIMEOUT_MS },
			);
		const parsed = z.object({ latencyMs: z.number() }).safeParse(data);
		return {
			ok: true,
			latencyMs: parsed.success ? parsed.data.latencyMs : null,
			message: "The destination works.",
		};
	} catch (e) {
		// Offline nodes are the caller's problem; a store that refuses the probe is an answer.
		if (e instanceof AppError && e.code === "AGENT_OFFLINE") throw e;
		return { ok: false, latencyMs: null, message: failureMessage(e) };
	}
}

/* ------------------------------------------------------ retention */

/**
 * Keep the newest `retentionCount` successful backups of a schedule and, when `retentionDays` is
 * set, only those younger than that. The newest successful backup is never pruned, and a row is
 * only removed after its object is gone, so an unreachable node is retried on the next run.
 * Failed and missed run rows older than 30 days are dropped as well.
 */
export async function applyRetention(rt: BackupRuntime, scheduleId: string): Promise<number> {
	const schedule = (
		await rt.db.select().from(backupSchedule).where(eq(backupSchedule.id, scheduleId)).limit(1)
	)[0];
	if (!schedule) return 0;
	const good = await rt.db
		.select()
		.from(backupRun)
		.where(
			and(
				eq(backupRun.scheduleId, schedule.id),
				eq(backupRun.status, "succeeded"),
				isNotNull(backupRun.objectKey),
			),
		)
		.orderBy(desc(backupRun.startedAt), desc(backupRun.id));
	const cutoff =
		schedule.retentionDays === null ? null : Date.now() - schedule.retentionDays * 86_400_000;
	const stale = good.filter(
		(r, i) =>
			i > 0 &&
			(i >= schedule.retentionCount || (cutoff !== null && r.startedAt.getTime() < cutoff)),
	);

	let pruned = 0;
	for (const run of stale) {
		if (!run.objectKey) continue;
		try {
			await deleteStoredObject(rt, { ...run, objectKey: run.objectKey });
		} catch (e) {
			log.warn(
				{ runId: run.id, err: failureMessage(e) },
				"could not delete an expired backup; will retry",
			);
			continue;
		}
		await rt.db
			.delete(backupRun)
			.where(and(eq(backupRun.id, run.id), eq(backupRun.organizationId, run.organizationId)));
		pruned++;
	}
	await rt.db
		.delete(backupRun)
		.where(
			and(
				eq(backupRun.scheduleId, schedule.id),
				eq(backupRun.status, "failed"),
				lt(backupRun.startedAt, new Date(Date.now() - FAILED_RUN_KEEP_MS)),
			),
		);
	if (pruned > 0) {
		await appendAudit(rt.db, {
			organizationId: schedule.organizationId,
			actorType: "system",
			actorLabel: "backup-retention",
			action: "backup.delete",
			resourceType: "service",
			resourceId: schedule.serviceId,
			metadata: { scheduleId: schedule.id, pruned, reason: "retention" },
		});
	}
	return pruned;
}

/* ------------------------------------------------- overlap and reaping */

/**
 * True while a backup of this service is still running, or one of its backups is being restored into
 * it (rows older than the agent's timeout do not count). `exceptRunId` leaves one run out, for the
 * restore that has just claimed its own row.
 */
export async function hasActiveRun(
	db: DbOrTx,
	serviceId: string,
	now = new Date(),
	exceptRunId?: string,
): Promise<boolean> {
	const cutoff = new Date(now.getTime() - STALE_RUN_MS);
	const rows = await db
		.select({ id: backupRun.id })
		.from(backupRun)
		.where(
			and(
				eq(backupRun.serviceId, serviceId),
				exceptRunId === undefined ? undefined : ne(backupRun.id, exceptRunId),
				or(
					and(eq(backupRun.status, "running"), gt(backupRun.startedAt, cutoff)),
					and(eq(backupRun.restoreStatus, "running"), gt(backupRun.restoreStartedAt, cutoff)),
				),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** Fail runs and restores that can no longer be alive: the API restarted or the result was lost. */
export async function reapStaleRuns(db: DbOrTx, now = new Date()): Promise<number> {
	const cutoff = new Date(now.getTime() - STALE_RUN_MS);
	const interrupted =
		"Interrupted: the control plane stopped or lost contact before the node reported a result.";
	const reaped = await db
		.update(backupRun)
		.set({ status: "failed", error: interrupted, finishedAt: now })
		.where(and(eq(backupRun.status, "running"), lt(backupRun.startedAt, cutoff)))
		.returning({
			id: backupRun.id,
			organizationId: backupRun.organizationId,
			serviceId: backupRun.serviceId,
			volumeName: backupRun.volumeName,
		});
	for (const r of reaped) {
		publishBackupEvent({
			organizationId: r.organizationId,
			kind: "backup",
			runId: r.id,
			serviceId: r.serviceId,
			volume: r.volumeName,
			status: "failed",
			error: "Interrupted",
			at: now.toISOString(),
		});
	}
	const restores = await db
		.update(backupRun)
		.set({ restoreStatus: "failed", restoreError: interrupted, restoreFinishedAt: now })
		.where(and(eq(backupRun.restoreStatus, "running"), lt(backupRun.restoreStartedAt, cutoff)))
		.returning({
			id: backupRun.id,
			organizationId: backupRun.organizationId,
			serviceId: backupRun.serviceId,
			volumeName: backupRun.volumeName,
		});
	for (const r of restores) {
		publishBackupEvent({
			organizationId: r.organizationId,
			kind: "restore",
			runId: r.id,
			serviceId: r.serviceId,
			volume: r.volumeName,
			status: "failed",
			error: "Interrupted",
			at: now.toISOString(),
		});
	}
	return reaped.length + restores.length;
}

/* ----------------------------------------------------------- restore */

export type RestoreJob = {
	run: { id: string; organizationId: string; serviceId: string; volume: string | null };
	nodeId: string;
	op: Extract<Op, { kind: "backup.restore" | "volume.restore" }>;
	/** Audit entry for the outcome; failures to write it are logged, never thrown. */
	onOutcome: (
		outcome: { status: "succeeded" } | { status: "failed"; error: string },
	) => Promise<void>;
};

async function finishRestore(
	rt: BackupRuntime,
	job: RestoreJob,
	outcome: { status: "succeeded" } | { status: "failed"; error: string },
): Promise<void> {
	const finishedAt = new Date();
	const error = outcome.status === "failed" ? outcome.error : null;
	await rt.db
		.update(backupRun)
		.set({ restoreStatus: outcome.status, restoreError: error, restoreFinishedAt: finishedAt })
		.where(and(eq(backupRun.id, job.run.id), eq(backupRun.organizationId, job.run.organizationId)));
	publishBackupEvent({
		organizationId: job.run.organizationId,
		kind: "restore",
		runId: job.run.id,
		serviceId: job.run.serviceId,
		volume: job.run.volume,
		status: outcome.status,
		error,
		at: finishedAt.toISOString(),
	});
}

/**
 * Send a restore to the node in the background (the row already says `running`), record the outcome on
 * the row, announce it and audit it. Never rejects; tracked like backups for shutdown and tests.
 */
export function executeRestore(rt: BackupRuntime, job: RestoreJob): Promise<void> {
	const work = (async () => {
		let outcome: { status: "succeeded" } | { status: "failed"; error: string };
		try {
			await rt.hub().call(job.nodeId, job.op, { timeoutMs: BACKUP_OP_TIMEOUT_MS });
			outcome = { status: "succeeded" };
		} catch (e) {
			if (!(e instanceof AppError)) log.error({ err: e, runId: job.run.id }, "restore failed");
			else log.warn({ runId: job.run.id, code: e.code }, "restore failed");
			outcome = {
				status: "failed",
				error: e instanceof AppError ? failureMessage(e) : "The restore failed.",
			};
		}
		await finishRestore(rt, job, outcome).catch((err: unknown) =>
			log.error({ err, runId: job.run.id }, "recording a restore outcome failed"),
		);
		await job
			.onOutcome(outcome)
			.catch((err: unknown) =>
				log.error({ err, runId: job.run.id }, "auditing a restore outcome failed"),
			);
	})().finally(() => inflight.delete(work));
	inflight.add(work);
	return work;
}
