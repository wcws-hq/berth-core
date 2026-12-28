import { backupRun, backupSchedule, backupTarget, node, service } from "@wcws/db";
import { AppError, newId, slug, type WorkloadRef, WorkloadStatusSchema } from "@wcws/shared";
import { and, desc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { getAgentHub } from "../gateway/hub";
import { findOrgKey, loadIdentity } from "./age";
import { nextRunAfter, validateCron } from "./cron";
import {
	accessKeyAad,
	assertSafeEndpoint,
	type DestinationCreateInput,
	type DestinationUpdateInput,
	encryptCredential,
	resolveDestination,
	s3Config,
	secretKeyAad,
	toDestinationDto,
} from "./destination";
import { publishBackupEvent } from "./events";
import {
	assertObjectKeyBelongs,
	type BackupKind,
	type BackupRuntime,
	type DatabaseAccess,
	deleteStoredObject,
	executeRestore,
	executeRun,
	hasActiveRun,
	loadDatabaseAccess,
	loadTarget,
	loadVolumeAccess,
	type ProbeOutcome,
	probeFromNode,
	type RestoreJob,
	STALE_RUN_MS,
} from "./runner";

const Id = z.string().min(1).max(64);

export const runtimeOf = (ctx: Pick<OrgContext, "deps">): BackupRuntime => ({
	db: ctx.deps.db,
	keyring: ctx.deps.keyring,
	hub: getAgentHub,
});

/* ------------------------------------------------------------ destinations */

export async function listDestinations(ctx: OrgContext, input: PageInput) {
	const rows = await ctx.repo.query(backupTarget, {
		where: [keysetBefore(backupTarget.createdAt, backupTarget.id, input.cursor)],
		orderBy: [desc(backupTarget.createdAt), desc(backupTarget.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	return { items: page.items.map(toDestinationDto), nextCursor: page.nextCursor };
}

export function createDestination(ctx: OrgContext, input: DestinationCreateInput) {
	return ctx.withTx(async (tx, repo) => {
		const id = newId("bkp");
		const keyring = ctx.deps.keyring;
		const local = input.kind === "local";
		const row = await repo.insert(backupTarget, {
			id,
			name: input.name,
			kind: input.kind,
			config: local ? { path: input.path } : s3Config(input),
			accessKey: encryptCredential(keyring, local ? "" : input.accessKeyId, accessKeyAad(id)),
			secretKey: encryptCredential(keyring, local ? "" : input.secretAccessKey, secretKeyAad(id)),
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "backup.create",
				resourceType: "backup_target",
				resourceId: id,
				resourceName: row.name,
				metadata: { what: "destination", kind: row.kind },
			},
			tx,
		);
		return toDestinationDto(row);
	});
}

export function updateDestination(ctx: OrgContext, input: DestinationUpdateInput) {
	return ctx.withTx(async (tx, repo) => {
		const row = found(
			await repo.selectOne(backupTarget, eq(backupTarget.id, input.id)),
			"Backup destination",
		);
		const s3Fields = [
			input.endpoint,
			input.region,
			input.bucket,
			input.prefix,
			input.forcePathStyle,
			input.accessKeyId,
			input.secretAccessKey,
		];
		if (row.kind === "local" && s3Fields.some((f) => f !== undefined)) {
			throw new AppError("BAD_REQUEST", "S3 settings do not apply to a local destination.");
		}
		if (row.kind === "s3" && input.path !== undefined) {
			throw new AppError("BAD_REQUEST", "A path does not apply to an S3 destination.");
		}
		const config: Record<string, string> = { ...row.config };
		if (input.path !== undefined) config.path = input.path;
		if (input.region !== undefined) config.region = input.region;
		if (input.bucket !== undefined) config.bucket = input.bucket;
		if (input.prefix !== undefined) config.prefix = input.prefix;
		if (input.forcePathStyle !== undefined) config.forcePathStyle = String(input.forcePathStyle);
		if (input.endpoint === null) delete config.endpoint;
		else if (input.endpoint !== undefined) config.endpoint = assertSafeEndpoint(input.endpoint);

		const keyring = ctx.deps.keyring;
		const [updated] = await repo.update(
			backupTarget,
			{
				...(input.name !== undefined ? { name: input.name } : {}),
				config,
				...(input.accessKeyId !== undefined
					? { accessKey: encryptCredential(keyring, input.accessKeyId, accessKeyAad(row.id)) }
					: {}),
				...(input.secretAccessKey !== undefined
					? { secretKey: encryptCredential(keyring, input.secretAccessKey, secretKeyAad(row.id)) }
					: {}),
				updatedAt: new Date(),
			},
			eq(backupTarget.id, row.id),
		);
		const next = found(updated, "Backup destination");
		await audit.record(
			ctx,
			{
				action: "backup.update",
				resourceType: "backup_target",
				resourceId: row.id,
				resourceName: next.name,
				metadata: {
					what: "destination",
					rotatedCredentials:
						input.accessKeyId !== undefined || input.secretAccessKey !== undefined,
				},
			},
			tx,
		);
		return toDestinationDto(next);
	});
}

export function deleteDestination(ctx: OrgContext, input: { id: string; force: boolean }) {
	return ctx.withTx(async (tx, repo) => {
		const row = found(
			await repo.selectOne(backupTarget, eq(backupTarget.id, input.id)),
			"Backup destination",
		);
		const schedules = await repo.select(backupSchedule, eq(backupSchedule.targetId, row.id));
		if (schedules.length > 0) {
			throw new AppError(
				"CONFLICT",
				"Schedules still back up to this destination. Delete them or point them elsewhere first.",
			);
		}
		const stored = await repo.query(backupRun, {
			where: [eq(backupRun.targetId, row.id), eq(backupRun.status, "succeeded")],
			limit: 1,
		});
		if (stored.length > 0 && !input.force) {
			throw new AppError(
				"CONFLICT",
				"Backups are stored at this destination and could no longer be restored or deleted. Delete them first, or confirm with force.",
			);
		}
		await repo.remove(backupTarget, eq(backupTarget.id, row.id));
		await audit.record(
			ctx,
			{
				action: "backup.delete",
				resourceType: "backup_target",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { what: "destination", force: input.force },
			},
			tx,
		);
		return { ok: true as const };
	});
}

export type DestinationTestResult = ProbeOutcome & { nodeId: string; nodeName: string };

/** The node that runs the test: the requested one, else the newest online node of the organization. */
async function pickNode(ctx: OrgContext, nodeId: string | undefined) {
	if (nodeId) {
		return found(await ctx.repo.selectOne(node, eq(node.id, nodeId)), "Node");
	}
	const hub = getAgentHub();
	const candidates = await ctx.repo.query(node, {
		where: [ne(node.status, "revoked")],
		orderBy: [desc(node.createdAt)],
		limit: 50,
	});
	const online = candidates.find((n) => hub.isOnline(n.id));
	if (!online) throw new AppError("AGENT_OFFLINE", "No node is online to run the test.");
	return online;
}

/** Real write, read and delete of a tiny object at the destination, performed by a node. */
export async function testDestination(
	ctx: OrgContext,
	input: { id: string; nodeId?: string },
): Promise<DestinationTestResult> {
	const target = found(
		await ctx.repo.selectOne(backupTarget, eq(backupTarget.id, input.id)),
		"Backup destination",
	);
	const picked = await pickNode(ctx, input.nodeId);
	const outcome = await probeFromNode(runtimeOf(ctx), picked.id, ctx.org.orgId, target.id);
	await audit.record(ctx, {
		action: "backup.update",
		resourceType: "backup_target",
		resourceId: target.id,
		resourceName: target.name,
		metadata: { what: "destination.test", nodeId: picked.id, ok: outcome.ok },
	});
	return { ...outcome, nodeId: picked.id, nodeName: picked.name };
}

/* --------------------------------------------------------------- schedules */

export const ScheduleUpsertInput = z
	.object({
		serviceId: Id,
		targetId: Id,
		kind: z.enum(["database", "volume"]).default("database"),
		/** Required for `volume` schedules (a volume of the service's spec), refused for databases. */
		volumeName: slug.optional(),
		cron: z.string().trim().min(1).max(100),
		retentionCount: z.number().int().min(1).max(365).default(7),
		/** Also drop backups older than this many days (the newest backup is always kept). */
		retentionDays: z.number().int().min(1).max(3650).nullable().default(null),
		enabled: z.boolean().default(true),
	})
	.refine((v) => (v.kind === "volume") === (v.volumeName !== undefined), {
		message: "A volume backup names its volume; a database backup does not.",
		path: ["volumeName"],
	});
export type ScheduleUpsertInput = z.infer<typeof ScheduleUpsertInput>;

const toScheduleDto = (
	r: typeof backupSchedule.$inferSelect,
	names: { service: string | null; target: string | null },
) => ({
	id: r.id,
	serviceId: r.serviceId,
	serviceName: names.service,
	targetId: r.targetId,
	targetName: names.target,
	kind: r.kind,
	volumeName: r.volumeName,
	cron: r.cron,
	retentionCount: r.retentionCount,
	retentionDays: r.retentionDays,
	enabled: r.enabled,
	lastRunAt: r.lastRunAt ? iso(r.lastRunAt) : null,
	nextRunAt: r.nextRunAt ? iso(r.nextRunAt) : null,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

async function namesFor(ctx: OrgContext, rows: Array<typeof backupSchedule.$inferSelect>) {
	const serviceIds = [...new Set(rows.map((r) => r.serviceId))];
	const targetIds = [...new Set(rows.map((r) => r.targetId))];
	const [services, targets] = await Promise.all([
		serviceIds.length === 0 ? [] : ctx.repo.select(service, inArray(service.id, serviceIds)),
		targetIds.length === 0
			? []
			: ctx.repo.select(backupTarget, inArray(backupTarget.id, targetIds)),
	]);
	const s = new Map(services.map((x) => [x.id, x.name]));
	const t = new Map(targets.map((x) => [x.id, x.name]));
	return (r: typeof backupSchedule.$inferSelect) =>
		toScheduleDto(r, { service: s.get(r.serviceId) ?? null, target: t.get(r.targetId) ?? null });
}

export async function listSchedules(ctx: OrgContext, input: PageInput & { serviceId?: string }) {
	const rows = await ctx.repo.query(backupSchedule, {
		where: [
			input.serviceId ? eq(backupSchedule.serviceId, input.serviceId) : undefined,
			keysetBefore(backupSchedule.createdAt, backupSchedule.id, input.cursor),
		],
		orderBy: [desc(backupSchedule.createdAt), desc(backupSchedule.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	const dto = await namesFor(ctx, page.items);
	return { items: page.items.map(dto), nextCursor: page.nextCursor };
}

/** One schedule per (service, destination, kind, volume): upserting an existing combination changes it in place. */
export function upsertSchedule(ctx: OrgContext, input: ScheduleUpsertInput) {
	const cron = validateCron(input.cron);
	const volumeName = input.kind === "volume" ? (input.volumeName ?? null) : null;
	return ctx.withTx(async (tx, repo) => {
		// Serialises concurrent upserts for one service so the combination stays unique.
		const [svc] = await tx
			.select()
			.from(service)
			.where(repo.where(service, eq(service.id, input.serviceId)))
			.for("update");
		const database = found(svc, input.kind === "volume" ? "Service" : "Database");
		if (input.kind === "volume") {
			if (!database.spec.volumes.some((v) => v.name === volumeName)) {
				throw new AppError("BAD_REQUEST", `The service has no volume named "${volumeName}".`);
			}
		} else {
			if (!database.spec.database)
				throw new AppError("BAD_REQUEST", "Only databases can be backed up.");
			if (database.spec.database.engine === "redis") {
				throw new AppError(
					"BAD_REQUEST",
					"Backups are not supported for Redis. Use its own persistence (RDB/AOF) instead.",
				);
			}
		}
		const target = found(
			await repo.selectOne(backupTarget, eq(backupTarget.id, input.targetId)),
			"Backup destination",
		);
		const existing = await repo.selectOne(
			backupSchedule,
			eq(backupSchedule.serviceId, database.id),
			eq(backupSchedule.targetId, target.id),
			eq(backupSchedule.kind, input.kind),
			volumeName === null
				? isNull(backupSchedule.volumeName)
				: eq(backupSchedule.volumeName, volumeName),
		);
		const now = new Date();
		const nextRunAt = input.enabled ? nextRunAfter(cron, now) : null;
		const values = {
			cron,
			retentionCount: input.retentionCount,
			retentionDays: input.retentionDays,
			enabled: input.enabled,
			nextRunAt,
			updatedAt: now,
		};
		let row: typeof backupSchedule.$inferSelect;
		if (existing) {
			const [updated] = await repo.update(
				backupSchedule,
				values,
				eq(backupSchedule.id, existing.id),
			);
			row = found(updated, "Schedule");
		} else {
			row = await repo.insert(backupSchedule, {
				id: newId("bks"),
				serviceId: database.id,
				targetId: target.id,
				kind: input.kind,
				volumeName,
				createdBy: ctx.user.id,
				...values,
			});
		}
		await audit.record(
			ctx,
			{
				action: existing ? "backup.update" : "backup.create",
				resourceType: "service",
				resourceId: database.id,
				resourceName: database.name,
				metadata: {
					what: "schedule",
					scheduleId: row.id,
					cron,
					retentionCount: row.retentionCount,
					retentionDays: row.retentionDays,
					enabled: row.enabled,
					targetId: target.id,
					kind: input.kind,
					volumeName,
				},
			},
			tx,
		);
		return toScheduleDto(row, { service: database.name, target: target.name });
	});
}

export function deleteSchedule(ctx: OrgContext, id: string) {
	return ctx.withTx(async (tx, repo) => {
		const [removed] = await repo.remove(backupSchedule, eq(backupSchedule.id, id));
		const row = found(removed, "Schedule");
		await audit.record(
			ctx,
			{
				action: "backup.delete",
				resourceType: "service",
				resourceId: row.serviceId,
				metadata: { what: "schedule", scheduleId: row.id },
			},
			tx,
		);
		return { ok: true as const };
	});
}

/* -------------------------------------------------------------------- runs */

export type ListRunsInput = PageInput & {
	serviceId?: string;
	targetId?: string;
	status?: "running" | "succeeded" | "failed";
	kind?: BackupKind;
};

const toRunDto = (
	r: typeof backupRun.$inferSelect,
	names: { service: string | null; target: string | null },
) => ({
	id: r.id,
	serviceId: r.serviceId,
	serviceName: names.service,
	scheduleId: r.scheduleId,
	targetId: r.targetId,
	targetName: names.target,
	kind: r.kind,
	volumeName: r.volumeName,
	status: r.status as "running" | "succeeded" | "failed",
	trigger: r.trigger as "manual" | "schedule",
	objectKey: r.objectKey,
	sizeBytes: r.sizeBytes,
	error: r.error,
	startedAt: iso(r.startedAt),
	finishedAt: r.finishedAt ? iso(r.finishedAt) : null,
	restoreStatus: r.restoreStatus as "running" | "succeeded" | "failed" | null,
	restoreError: r.restoreError,
	restoreStartedAt: r.restoreStartedAt ? iso(r.restoreStartedAt) : null,
	restoreFinishedAt: r.restoreFinishedAt ? iso(r.restoreFinishedAt) : null,
});

export async function listRuns(ctx: OrgContext, input: ListRunsInput) {
	const rows = await ctx.repo.query(backupRun, {
		where: [
			input.serviceId ? eq(backupRun.serviceId, input.serviceId) : undefined,
			input.targetId ? eq(backupRun.targetId, input.targetId) : undefined,
			input.status ? eq(backupRun.status, input.status) : undefined,
			input.kind ? eq(backupRun.kind, input.kind) : undefined,
			keysetBefore(backupRun.startedAt, backupRun.id, input.cursor),
		],
		orderBy: [desc(backupRun.startedAt), desc(backupRun.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.startedAt, r.id));
	const serviceIds = [...new Set(page.items.map((r) => r.serviceId))];
	const targetIds = [...new Set(page.items.flatMap((r) => (r.targetId ? [r.targetId] : [])))];
	const [services, targets] = await Promise.all([
		serviceIds.length === 0 ? [] : ctx.repo.select(service, inArray(service.id, serviceIds)),
		targetIds.length === 0
			? []
			: ctx.repo.select(backupTarget, inArray(backupTarget.id, targetIds)),
	]);
	const s = new Map(services.map((x) => [x.id, x.name]));
	const t = new Map(targets.map((x) => [x.id, x.name]));
	return {
		items: page.items.map((r) =>
			toRunDto(r, {
				service: s.get(r.serviceId) ?? null,
				target: r.targetId ? (t.get(r.targetId) ?? null) : null,
			}),
		),
		nextCursor: page.nextCursor,
	};
}

/**
 * Manual backup: the run row and its audit entry commit first, the dump then runs in the
 * background and the outcome lands on the row (and on the `backup.events` stream).
 */
export async function startManualRun(
	ctx: OrgContext,
	input: { serviceId: string; targetId: string; kind: BackupKind; volumeName?: string },
) {
	const isVolume = input.kind === "volume";
	const volumeName = isVolume ? (input.volumeName ?? null) : null;
	const svc = found(
		await ctx.repo.selectOne(service, eq(service.id, input.serviceId)),
		isVolume ? "Service" : "Database",
	);
	const target = found(
		await ctx.repo.selectOne(backupTarget, eq(backupTarget.id, input.targetId)),
		"Backup destination",
	);
	const rt = runtimeOf(ctx);
	let nodeId: string;
	if (isVolume) {
		if (volumeName === null) throw new AppError("BAD_REQUEST", "Name the volume to back up.");
		nodeId = (await loadVolumeAccess(ctx.deps.db, ctx.org.orgId, svc.id, volumeName)).nodeId;
	} else {
		if (!svc.spec.database) throw new AppError("BAD_REQUEST", "Only databases can be backed up.");
		// Validates the engine (Redis is refused) and the credentials before a row is created.
		nodeId = (await loadDatabaseAccess(rt, ctx.org.orgId, svc.id)).nodeId;
	}
	const subject = isVolume ? "service" : "database";
	if (!rt.hub().isOnline(nodeId)) {
		throw new AppError("AGENT_OFFLINE", `The node of this ${subject} is offline.`);
	}
	if (await hasActiveRun(ctx.deps.db, svc.id)) {
		throw new AppError(
			"CONFLICT",
			isVolume
				? "A backup or restore of this service is already running."
				: "A backup of this database is already running.",
		);
	}
	const run = await ctx.withTx(async (tx, repo) => {
		const id = newId("brn");
		const row = await repo.insert(backupRun, {
			id,
			serviceId: svc.id,
			targetId: target.id,
			kind: input.kind,
			volumeName,
			status: "running",
			trigger: "manual",
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "backup.run",
				resourceType: "service",
				resourceId: svc.id,
				resourceName: svc.name,
				metadata: {
					runId: id,
					targetId: target.id,
					trigger: "manual",
					...(isVolume ? { kind: "volume", volumeName } : {}),
				},
			},
			tx,
		);
		return row;
	});
	publishBackupEvent({
		organizationId: ctx.org.orgId,
		kind: "backup",
		runId: run.id,
		serviceId: svc.id,
		volume: volumeName,
		status: "running",
		error: null,
		at: run.startedAt.toISOString(),
	});
	void executeRun(rt, {
		id: run.id,
		organizationId: ctx.org.orgId,
		serviceId: svc.id,
		targetId: target.id,
		scheduleId: null,
		kind: input.kind,
		volumeName,
	});
	return toRunDto(run, { service: svc.name, target: target.name });
}

type Liveness = "live" | "not_running";

/**
 * Whether the node reports the database as running. Anything unreadable counts as live, because the
 * caller uses this to demand an explicit confirmation, which must never be skipped by accident.
 */
async function livenessOf(
	rt: BackupRuntime,
	nodeId: string,
	serviceId: string,
	ref: DatabaseAccess["ref"],
): Promise<Liveness> {
	try {
		const data = await rt
			.hub()
			.call(nodeId, { kind: "workload.status", refs: [ref] }, { timeoutMs: 15_000 });
		const parsed = z.array(WorkloadStatusSchema).safeParse(data);
		const status = parsed.success ? parsed.data.find((s) => s.workloadId === serviceId) : undefined;
		if (status && status.phase !== "running" && status.phase !== "degraded") return "not_running";
	} catch (e) {
		if (e instanceof AppError && e.code === "AGENT_OFFLINE") throw e;
	}
	return "live";
}

/**
 * Start restoring a backup into its database or volume and return at once: the restore replaces the current
 * data and can run for hours, so the node works in the background. The run row carries
 * `restoreStatus` (`running`, then `succeeded` or `failed`), `backup.events` announces each change, and
 * the audit trail gets an entry when it starts and another with the outcome.
 *
 * A database must be running (a dump is loaded through its engine) and `confirm` must equal the service
 * name. A volume is replaced under the workload: it needs the service to be stopped, or `confirm` equal to
 * the service name to accept replacing the files of a running one. Either kind is refused while a backup
 * or another restore of the same service is active.
 */
export async function restoreBackup(ctx: OrgContext, input: { runId: string; confirm?: string }) {
	const run = found(await ctx.repo.selectOne(backupRun, eq(backupRun.id, input.runId)), "Backup");
	if (run.status !== "succeeded" || !run.objectKey) {
		throw new AppError("BAD_REQUEST", "Only a successful backup can be restored.");
	}
	if (!run.targetId)
		throw new AppError("BAD_REQUEST", "The destination of this backup was deleted.");
	const objectKey = run.objectKey;
	const volumeName = run.kind === "volume" ? run.volumeName : null;
	const rt = runtimeOf(ctx);
	const orgId = ctx.org.orgId;
	const target = await loadTarget(ctx.deps.db, orgId, run.targetId);

	let access: { serviceId: string; serviceName: string; nodeId: string; ref: WorkloadRef };
	let buildOp: (identity: string) => RestoreJob["op"];
	const source = resolveDestination(ctx.deps.keyring, target);
	if (run.kind === "volume") {
		if (volumeName === null) throw new AppError("BAD_REQUEST", "This backup names no volume.");
		if (run.sha256 === null || !run.sizeBytes) {
			throw new AppError(
				"BAD_REQUEST",
				"This backup has no recorded digest, so its integrity cannot be verified and it is not restored.",
			);
		}
		const { sha256, sizeBytes } = { sha256: run.sha256, sizeBytes: run.sizeBytes };
		const vol = await loadVolumeAccess(ctx.deps.db, orgId, run.serviceId, volumeName);
		access = vol;
		buildOp = (ageIdentity) => ({
			kind: "volume.restore",
			backupRunId: run.id,
			ref: vol.ref,
			volume: vol.volume.name,
			mountPath: vol.volume.mountPath,
			source,
			objectKey,
			ageIdentity,
			sha256,
			sizeBytes,
		});
	} else {
		const db = await loadDatabaseAccess(rt, orgId, run.serviceId);
		access = db;
		buildOp = (ageIdentity) => ({
			kind: "backup.restore",
			backupRunId: run.id,
			ref: db.ref,
			db: db.db,
			source,
			objectKey,
			ageIdentity,
		});
	}
	assertObjectKeyBelongs(access.ref, objectKey, volumeName);
	const noun = volumeName === null ? "database" : "service";
	if (!rt.hub().isOnline(access.nodeId)) {
		throw new AppError("AGENT_OFFLINE", `The node of this ${noun} is offline.`);
	}
	if (await hasActiveRun(ctx.deps.db, access.serviceId)) {
		throw new AppError(
			"CONFLICT",
			`A backup or restore of this ${noun} is running. Wait for it to finish.`,
		);
	}
	const liveness = await livenessOf(rt, access.nodeId, access.serviceId, access.ref);
	if (volumeName === null) {
		if (liveness === "not_running") {
			throw new AppError("CONFLICT", "The database is not running. Start it before restoring.");
		}
		if (input.confirm !== access.serviceName) {
			throw new AppError(
				"CONFLICT",
				`Restoring replaces the current data of the running database "${access.serviceName}". Pass its name as confirm to proceed.`,
			);
		}
	} else if (liveness === "live" && input.confirm !== access.serviceName) {
		throw new AppError(
			"CONFLICT",
			`Restoring replaces the files of volume "${volumeName}" while "${access.serviceName}" may be using them. Stop the service, or pass its name as confirm to proceed.`,
		);
	}
	const identity = await loadIdentity(ctx.deps.db, ctx.deps.keyring, orgId);
	const subject = {
		resourceType: "service",
		resourceId: access.serviceId,
		resourceName: access.serviceName,
	};
	const meta = {
		runId: run.id,
		objectKey,
		targetId: target.id,
		...(volumeName === null ? {} : { kind: "volume", volumeName }),
	};
	const event = (status: "running" | "succeeded" | "failed", error: string | null) =>
		publishBackupEvent({
			organizationId: orgId,
			kind: "restore",
			runId: run.id,
			serviceId: access.serviceId,
			volume: volumeName,
			status,
			error,
			at: new Date().toISOString(),
		});

	// Claim the run and write the "started" entry together: a second restore of the same backup loses the
	// race, and the service row lock makes the activity check atomic with the claim for the whole service.
	await ctx.withTx(async (tx) => {
		await tx
			.select({ id: service.id })
			.from(service)
			.where(and(eq(service.id, access.serviceId), eq(service.organizationId, orgId)))
			.for("update");
		const claimed = await tx
			.update(backupRun)
			.set({
				restoreStatus: "running",
				restoreError: null,
				restoreStartedAt: new Date(),
				restoreFinishedAt: null,
			})
			.where(
				and(
					eq(backupRun.id, run.id),
					eq(backupRun.organizationId, orgId),
					or(
						isNull(backupRun.restoreStatus),
						ne(backupRun.restoreStatus, "running"),
						lt(backupRun.restoreStartedAt, new Date(Date.now() - STALE_RUN_MS)),
					),
				),
			)
			.returning({ id: backupRun.id });
		if (claimed.length === 0) {
			throw new AppError("CONFLICT", "This backup is already being restored.");
		}
		if (await hasActiveRun(tx, access.serviceId, new Date(), run.id)) {
			throw new AppError(
				"CONFLICT",
				`A backup or restore of this ${noun} is running. Wait for it to finish.`,
			);
		}
		await audit.record(
			ctx,
			{ action: "backup.restore", ...subject, metadata: { ...meta, phase: "started" } },
			tx,
		);
	});
	event("running", null);
	void executeRestore(rt, {
		run: { id: run.id, organizationId: orgId, serviceId: access.serviceId, volume: volumeName },
		nodeId: access.nodeId,
		op: buildOp(identity),
		onOutcome: async (outcome) => {
			await audit.record(ctx, {
				action: "backup.restore",
				...subject,
				metadata:
					outcome.status === "succeeded"
						? { ...meta, phase: "succeeded" }
						: { ...meta, phase: "failed", error: outcome.error },
			});
		},
	});
	return {
		ok: true as const,
		runId: run.id,
		serviceId: access.serviceId,
		status: "running" as const,
	};
}

/** Remove a backup: its stored object first, then the row. With `force` a store that cannot be reached does not block it. */
export async function deleteBackup(ctx: OrgContext, input: { runId: string; force: boolean }) {
	const run = found(await ctx.repo.selectOne(backupRun, eq(backupRun.id, input.runId)), "Backup");
	if (run.status === "running") throw new AppError("CONFLICT", "This backup is still running.");
	let removed: boolean | null = null;
	let objectError: string | null = null;
	if (run.objectKey && run.status === "succeeded") {
		try {
			removed = await deleteStoredObject(runtimeOf(ctx), { ...run, objectKey: run.objectKey });
		} catch (e) {
			if (!input.force) throw e;
			objectError = e instanceof AppError ? e.message : "The object could not be deleted.";
		}
	}
	return ctx.withTx(async (tx, repo) => {
		await repo.remove(backupRun, eq(backupRun.id, run.id));
		await audit.record(
			ctx,
			{
				action: "backup.delete",
				resourceType: "service",
				resourceId: run.serviceId,
				metadata: {
					what: "backup",
					runId: run.id,
					objectKey: run.objectKey,
					objectRemoved: removed,
					force: input.force,
					...(objectError ? { objectError } : {}),
				},
			},
			tx,
		);
		return { ok: true as const, objectRemoved: removed, objectError };
	});
}

/* --------------------------------------------------------------------- key */

/** The public half of the organization's backup key. Never creates it: the first backup does. */
export async function getBackupKey(ctx: OrgContext) {
	const key = await findOrgKey(ctx.deps.db, ctx.org.orgId);
	return {
		exists: key !== null,
		recipient: key?.recipient ?? null,
		createdAt: key?.createdAt ?? null,
	};
}

/**
 * The private key, for restoring a backup without this control plane. Audited before it is read;
 * anyone holding it can decrypt every backup of the organization.
 */
export async function revealBackupKey(ctx: OrgContext) {
	const key = found(await findOrgKey(ctx.deps.db, ctx.org.orgId), "Backup key");
	await audit.record(ctx, {
		action: "secret.reveal",
		resourceType: "backup_key",
		resourceId: ctx.org.orgId,
		metadata: { purpose: "backup.key.reveal" },
	});
	return {
		recipient: key.recipient,
		identity: await loadIdentity(ctx.deps.db, ctx.deps.keyring, ctx.org.orgId),
	};
}
