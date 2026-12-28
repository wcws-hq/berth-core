import { randomBytes } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	appendAudit,
	type Database,
	deployment,
	service,
	serviceRevision,
	upload,
	uploadGrant,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	UPLOAD_GRANT_MAX_DOWNLOADS,
	UPLOAD_GRANT_TTL_SEC,
	UPLOAD_TTL_HOURS,
	type UploadFormat,
	type UploadRef,
} from "@wcws/shared";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { Config } from "../../config";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { PENDING_OR_RUNNING } from "../deploy/state";

const log = getLogger("upload");

const UPLOAD_ID_RE = /^upl_[0-9a-z]{20}$/;
const HOUR_MS = 3_600_000;
/** A partial upload older than this is a crashed request, not one still streaming. */
const PART_FILE_MAX_AGE_MS = HOUR_MS;
/** Expired grants stay this long for the audit trail of a build, then go. */
const GRANT_KEEP_MS = 24 * HOUR_MS;

/** Where an upload's bytes live. The id is checked first so a forged value can never name another path. */
export function uploadFilePath(config: Pick<Config, "paths">, id: string): string {
	if (!UPLOAD_ID_RE.test(id)) throw new AppError("BAD_REQUEST", "Invalid upload id.");
	return join(config.paths.uploads, `${id}.bin`);
}

export function uploadPartPath(config: Pick<Config, "paths">, id: string): string {
	if (!UPLOAD_ID_RE.test(id)) throw new AppError("BAD_REQUEST", "Invalid upload id.");
	return join(config.paths.uploads, `${id}.part`);
}

type UploadRow = typeof upload.$inferSelect;

/** The spec's `source.uploadId`, as SQL, for the services (and revisions) that reference an upload. */
const specUploadId = (column: typeof service.spec | typeof serviceRevision.spec) =>
	sql<string | null>`${column} -> 'source' ->> 'uploadId'`;

export type UploadUser = { serviceId: string; serviceName: string };

/** Services whose current spec builds from one of these uploads (ids, in the organization). */
async function servicesUsing(
	db: Database,
	organizationId: string,
	uploadIds: readonly string[],
): Promise<Map<string, UploadUser[]>> {
	const used = new Map<string, UploadUser[]>();
	if (uploadIds.length === 0) return used;
	const rows = await db
		.select({ id: service.id, name: service.name, uploadId: specUploadId(service.spec) })
		.from(service)
		.where(
			and(
				eq(service.organizationId, organizationId),
				inArray(specUploadId(service.spec), [...uploadIds]),
			),
		);
	for (const r of rows) {
		if (!r.uploadId) continue;
		used.set(r.uploadId, [
			...(used.get(r.uploadId) ?? []),
			{ serviceId: r.id, serviceName: r.name },
		]);
	}
	return used;
}

/** Upload ids a queued or running deployment still has to build from (its revision may differ from the current spec). */
async function uploadsInFlight(db: Database, uploadIds?: readonly string[]): Promise<Set<string>> {
	const id = specUploadId(serviceRevision.spec);
	const rows = await db
		.select({ uploadId: id })
		.from(deployment)
		.innerJoin(serviceRevision, eq(serviceRevision.id, deployment.revisionId))
		.where(
			and(
				inArray(deployment.status, [...PENDING_OR_RUNNING]),
				uploadIds ? inArray(id, [...uploadIds]) : sql`${id} is not null`,
			),
		);
	return new Set(rows.flatMap((r) => (r.uploadId ? [r.uploadId] : [])));
}

const toDto = (r: UploadRow, users: readonly UploadUser[], building: boolean) => ({
	id: r.id,
	filename: r.filename,
	sha256: r.sha256,
	size: r.sizeBytes,
	format: r.format,
	entries: r.entries,
	preview: r.summary.preview,
	detected: r.summary.detected,
	createdAt: iso(r.createdAt),
	createdBy: r.createdBy,
	/** Services that build from this archive right now; while any exists the archive cannot be deleted. */
	usedBy: users,
	inUse: users.length > 0 || building,
});

export async function listUploads(ctx: OrgContext, input: PageInput) {
	const rows = await ctx.repo.query(upload, {
		where: [keysetBefore(upload.createdAt, upload.id, input.cursor)],
		orderBy: [desc(upload.createdAt), desc(upload.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	const ids = page.items.map((r) => r.id);
	const [users, building] = await Promise.all([
		servicesUsing(ctx.deps.db, ctx.org.orgId, ids),
		uploadsInFlight(ctx.deps.db, ids),
	]);
	return {
		items: page.items.map((r) => toDto(r, users.get(r.id) ?? [], building.has(r.id))),
		nextCursor: page.nextCursor,
	};
}

export async function getUpload(ctx: OrgContext, id: string) {
	const row = found(await ctx.repo.selectOne(upload, eq(upload.id, id)), "Upload");
	const [users, building] = await Promise.all([
		servicesUsing(ctx.deps.db, ctx.org.orgId, [row.id]),
		uploadsInFlight(ctx.deps.db, [row.id]),
	]);
	return toDto(row, users.get(row.id) ?? [], building.has(row.id));
}

/** Remove an upload no service builds from: the row and its audit entry commit together, then the file goes. */
export async function deleteUpload(ctx: OrgContext, id: string) {
	const row = await ctx.withTx(async (tx, repo) => {
		const [locked] = await tx
			.select()
			.from(upload)
			.where(repo.where(upload, eq(upload.id, id)))
			.for("update");
		const target = found(locked, "Upload");
		const [users, building] = await Promise.all([
			servicesUsing(ctx.deps.db, ctx.org.orgId, [target.id]),
			uploadsInFlight(ctx.deps.db, [target.id]),
		]);
		const names = users.get(target.id) ?? [];
		if (names.length > 0 || building.has(target.id)) {
			throw new AppError(
				"CONFLICT",
				names.length > 0
					? `This archive is the source of ${names.map((n) => n.serviceName).join(", ")}. Upload another source for it first.`
					: "A deployment is building from this archive right now.",
			);
		}
		await repo.remove(upload, eq(upload.id, target.id));
		await audit.record(
			ctx,
			{
				action: "upload.delete",
				resourceType: "upload",
				resourceId: target.id,
				resourceName: target.filename ?? target.id,
				metadata: { sha256: target.sha256, size: target.sizeBytes },
			},
			tx,
		);
		return target;
	});
	await rm(uploadFilePath(ctx.deps.config, row.id), { force: true }).catch((err: unknown) =>
		log.error({ err, uploadId: row.id }, "could not remove an uploaded file"),
	);
	return { ok: true as const };
}

/* ---------------------------------------------------------------- grants */

/**
 * A short-lived permission for one node to download one upload for one build. The control plane signs the
 * returned reference into `build.run`; the gateway honours the grant only for that node.
 */
export async function createUploadGrant(
	db: Database,
	config: Pick<Config, "paths">,
	input: { organizationId: string; uploadId: string; nodeId: string; deploymentId: string },
	now = new Date(),
): Promise<UploadRef> {
	const row = (
		await db
			.select()
			.from(upload)
			.where(and(eq(upload.id, input.uploadId), eq(upload.organizationId, input.organizationId)))
			.limit(1)
	)[0];
	if (!row) {
		throw new AppError(
			"NOT_FOUND",
			"The uploaded source no longer exists. Upload it again and deploy.",
		);
	}
	const file = await stat(uploadFilePath(config, row.id)).catch(() => null);
	if (!file?.isFile() || file.size !== row.sizeBytes) {
		throw new AppError(
			"RUNTIME_ERROR",
			"The stored copy of the uploaded source is missing or damaged. Upload it again and deploy.",
		);
	}
	const grantId = randomBytes(32).toString("base64url");
	await db.insert(uploadGrant).values({
		id: grantId,
		organizationId: input.organizationId,
		uploadId: row.id,
		nodeId: input.nodeId,
		deploymentId: input.deploymentId,
		expiresAt: new Date(now.getTime() + UPLOAD_GRANT_TTL_SEC * 1000),
	});
	return {
		grantId,
		sha256: row.sha256,
		sizeBytes: row.sizeBytes,
		format: row.format as UploadFormat,
	};
}

/** Grants of a deployment end with its build, whatever the outcome. */
export async function revokeDeploymentGrants(
	db: Database,
	organizationId: string,
	deploymentId: string,
): Promise<void> {
	await db
		.delete(uploadGrant)
		.where(
			and(
				eq(uploadGrant.organizationId, organizationId),
				eq(uploadGrant.deploymentId, deploymentId),
			),
		);
}

/**
 * Spend one download of a grant for the node that presents it. One atomic statement checks the node, the
 * expiry and the download budget, so concurrent or replayed requests cannot exceed `UPLOAD_GRANT_MAX_DOWNLOADS`.
 * Returns null for every refusal; the caller answers all of them the same way.
 */
export async function consumeUploadGrant(
	db: Database,
	grantId: string,
	nodeId: string,
	now = new Date(),
): Promise<UploadRow | null> {
	const [grant] = await db
		.update(uploadGrant)
		.set({ downloads: sql`${uploadGrant.downloads} + 1` })
		.where(
			and(
				eq(uploadGrant.id, grantId),
				eq(uploadGrant.nodeId, nodeId),
				sql`${uploadGrant.expiresAt} > ${now.toISOString()}::timestamptz`,
				lt(uploadGrant.downloads, UPLOAD_GRANT_MAX_DOWNLOADS),
			),
		)
		.returning({ uploadId: uploadGrant.uploadId, organizationId: uploadGrant.organizationId });
	if (!grant) return null;
	return (
		(
			await db
				.select()
				.from(upload)
				.where(and(eq(upload.id, grant.uploadId), eq(upload.organizationId, grant.organizationId)))
				.limit(1)
		)[0] ?? null
	);
}

/* --------------------------------------------------------------- cleanup */

export type CleanupResult = { removed: number; strayFiles: number; grants: number };

/**
 * Remove uploads nothing builds from once they are older than `UPLOAD_TTL_HOURS` (a fresh upload is given time
 * to be attached to a service), files nobody owns (a crashed request, a lost row) and expired grants.
 */
export async function cleanupUploads(
	db: Database,
	config: Pick<Config, "paths">,
	now = new Date(),
): Promise<CleanupResult> {
	const cutoff = new Date(now.getTime() - UPLOAD_TTL_HOURS * HOUR_MS);
	const referenced = new Set<string>();
	const bySpec = await db
		.select({ uploadId: specUploadId(service.spec) })
		.from(service)
		.where(sql`${specUploadId(service.spec)} is not null`);
	for (const r of bySpec) if (r.uploadId) referenced.add(r.uploadId);
	for (const id of await uploadsInFlight(db)) referenced.add(id);

	const old = await db.select().from(upload).where(lt(upload.createdAt, cutoff));
	const candidates = old.filter((r) => !referenced.has(r.id));
	let removed = 0;
	for (const row of candidates) {
		const [gone] = await db
			.delete(upload)
			.where(eq(upload.id, row.id))
			.returning({ id: upload.id });
		if (!gone) continue;
		removed++;
		await rm(uploadFilePath(config, row.id), { force: true }).catch((err: unknown) =>
			log.error({ err, uploadId: row.id }, "could not remove an expired upload"),
		);
		await appendAudit(db, {
			organizationId: row.organizationId,
			actorType: "system",
			actorLabel: "upload-cleanup",
			action: "upload.delete",
			resourceType: "upload",
			resourceId: row.id,
			resourceName: row.filename ?? row.id,
			metadata: { reason: "expired", sha256: row.sha256, size: row.sizeBytes },
		});
	}

	const grants = await db
		.delete(uploadGrant)
		.where(lt(uploadGrant.expiresAt, new Date(now.getTime() - GRANT_KEEP_MS)))
		.returning({ id: uploadGrant.id });

	return { removed, strayFiles: await removeStrayFiles(db, config, now), grants: grants.length };
}

/** Partial files of crashed requests, and stored files whose row is gone, once they are clearly not in use. */
async function removeStrayFiles(
	db: Database,
	config: Pick<Config, "paths">,
	now: Date,
): Promise<number> {
	const names = await readdir(config.paths.uploads).catch(() => []);
	const files = names.flatMap((name) => {
		const m = /^(upl_[0-9a-z]{20})\.(part|bin)$/.exec(name);
		return m?.[1] && m[2] ? [{ name, id: m[1], kind: m[2] }] : [];
	});
	if (files.length === 0) return 0;
	const known = new Set(
		(
			await db
				.select({ id: upload.id })
				.from(upload)
				.where(
					inArray(
						upload.id,
						files.map((f) => f.id),
					),
				)
		).map((r) => r.id),
	);
	let removed = 0;
	for (const f of files) {
		const path = join(config.paths.uploads, f.name);
		const age = await stat(path).then(
			(s) => now.getTime() - s.mtimeMs,
			() => null,
		);
		if (age === null) continue;
		const stray =
			f.kind === "part"
				? age > PART_FILE_MAX_AGE_MS
				: !known.has(f.id) && age > PART_FILE_MAX_AGE_MS;
		if (!stray) continue;
		await rm(path, { force: true });
		removed++;
	}
	return removed;
}

/** Hourly cleanup of uploads; `stop()` waits for a pass in progress. */
export function startUploadCleanup(
	db: Database,
	config: Pick<Config, "paths">,
	intervalMs = HOUR_MS,
): { stop(): Promise<void> } {
	let running: Promise<unknown> = Promise.resolve();
	const pass = () => {
		running = cleanupUploads(db, config).then(
			(r) => {
				if (r.removed + r.strayFiles + r.grants > 0) log.info(r, "upload cleanup finished");
			},
			(err: unknown) => log.error({ err }, "upload cleanup failed"),
		);
	};
	pass();
	const timer = setInterval(pass, intervalMs);
	timer.unref();
	return {
		async stop() {
			clearInterval(timer);
			await running;
		},
	};
}

/** Used by the HTTP route: how much the organization already stores, for the quota. */
export async function storedBytes(db: Database, organizationId: string): Promise<number> {
	const [row] = await db
		.select({ total: sql<string>`coalesce(sum(${upload.sizeBytes}), 0)` })
		.from(upload)
		.where(eq(upload.organizationId, organizationId));
	return Number(row?.total ?? 0);
}
