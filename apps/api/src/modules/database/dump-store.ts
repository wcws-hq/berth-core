import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm, stat, statfs, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { randomToken, safeEqual, sha256Hex } from "@wcws/crypto";
import {
	appendAudit,
	type Database,
	type DbOrTx,
	databaseDump,
	databaseImport,
	service,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	DUMP_MAX_BYTES,
	DUMP_PART_MAX_BYTES,
	DUMP_READY_TTL_HOURS,
	DUMP_UPLOAD_TTL_SEC,
	type DumpRef,
	ID_PREFIX,
	newId,
	UPLOAD_GRANT_MAX_DOWNLOADS,
	UPLOAD_GRANT_TTL_SEC,
} from "@wcws/shared";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Config } from "../../config";
import { dumpFit, inspectDumpFile } from "./dump-format";
import { describeDatabase } from "./service";

/**
 * Where uploaded database dumps live between the upload and the import: one file per dump on the control plane's
 * disk, one row that says how far the upload got. A dump arrives in parts, each appended at the offset the row
 * expects, so an upload survives a dropped connection and passes proxies that cap the size of one request.
 */

const log = getLogger("database.dump");

const DUMP_ID_RE = /^dmp_[0-9a-z]{20}$/;
const DUMP_FILE_RE = /^(dmp_[0-9a-z]{20})\.bin$/;
const HOUR_MS = 3_600_000;
const GIB = 1024 * 1024 * 1024;
/** Everything an organization may keep stored at once, counting uploads still in progress. */
export const ORG_DUMP_QUOTA_BYTES = 24 * GIB;
/** A part is refused when storing it would leave less than this free on the control plane's disk. */
const DISK_RESERVE_BYTES = 2 * GIB;
/** A stored file without a row is removed once it is this old (a crashed request, a deleted database). */
const STRAY_FILE_MAX_AGE_MS = HOUR_MS;
/** Compared against when no dump matches, so an unknown id costs the same time as a wrong token. */
const DECOY_HASH = sha256Hex("berth-dump-token-decoy");

type Paths = Pick<Config, "paths">;
export type DumpRow = typeof databaseDump.$inferSelect;

/** Where a dump's bytes live. The id is checked first so a forged value can never name another path. */
export function dumpFilePath(config: Paths, id: string): string {
	if (!DUMP_ID_RE.test(id)) throw new AppError("BAD_REQUEST", "Invalid dump id.");
	return join(config.paths.dumps, `${id}.bin`);
}

/* ------------------------------------------------------------------- rows */

/** The dump waiting for one database, if any. */
export async function dumpOfService(db: DbOrTx, serviceId: string): Promise<DumpRow | null> {
	const [row] = await db
		.select()
		.from(databaseDump)
		.where(eq(databaseDump.serviceId, serviceId))
		.limit(1);
	return row ?? null;
}

/** True while an import into this database runs: its dump must stay where it is. */
export async function importRunning(db: DbOrTx, serviceId: string): Promise<boolean> {
	const [row] = await db
		.select({ id: databaseImport.id })
		.from(databaseImport)
		.where(and(eq(databaseImport.serviceId, serviceId), eq(databaseImport.status, "running")))
		.limit(1);
	return row !== undefined;
}

/** Removes the stored bytes of a dump. Never throws: a file left behind is removed by the cleanup pass. */
export async function removeDumpFile(config: Paths, id: string): Promise<void> {
	await rm(dumpFilePath(config, id), { force: true }).catch((err: unknown) =>
		log.error({ err, dumpId: id }, "could not remove a stored dump"),
	);
}

/** Removes a dump: the row first, so nothing can be appended or granted any more, then the bytes. */
export async function removeDump(db: Database, config: Paths, id: string): Promise<DumpRow | null> {
	const [gone] = await db.delete(databaseDump).where(eq(databaseDump.id, id)).returning();
	if (!gone) return null;
	await removeDumpFile(config, id);
	return gone;
}

/**
 * Opens a new, empty dump for a database and returns its upload token, which is shown once and stored only as a
 * hash. The caller removed the database's previous dump in the same transaction (one dump per database).
 */
export async function openDump(
	tx: DbOrTx,
	input: {
		organizationId: string;
		serviceId: string;
		createdBy: string;
		filename: string | null;
	},
	now = new Date(),
): Promise<{ row: DumpRow; token: string }> {
	const token = randomToken();
	const [row] = await tx
		.insert(databaseDump)
		.values({
			id: newId(ID_PREFIX.databaseDump),
			organizationId: input.organizationId,
			serviceId: input.serviceId,
			status: "uploading",
			tokenHash: sha256Hex(token),
			filename: input.filename,
			expiresAt: new Date(now.getTime() + DUMP_UPLOAD_TTL_SEC * 1000),
			createdBy: input.createdBy,
		})
		.returning();
	if (!row) throw new AppError("INTERNAL", "The dump could not be recorded.");
	return { row, token };
}

/**
 * The dump an upload token belongs to, or null. An unknown id, a wrong token and a token past its time all answer
 * the same way and take the same time. A finished dump still answers, so its uploader can ask for the result again.
 */
export async function dumpForToken(
	db: Database,
	id: string,
	token: string,
	now = new Date(),
): Promise<DumpRow | null> {
	const row = DUMP_ID_RE.test(id)
		? (await db.select().from(databaseDump).where(eq(databaseDump.id, id)).limit(1))[0]
		: undefined;
	const matches = safeEqual(row?.tokenHash ?? DECOY_HASH, sha256Hex(token));
	if (!row || !matches || row.expiresAt.getTime() <= now.getTime()) return null;
	return row;
}

async function storedDumpBytes(db: Database, organizationId: string): Promise<number> {
	const [row] = await db
		.select({ total: sql<string>`coalesce(sum(${databaseDump.sizeBytes}), 0)` })
		.from(databaseDump)
		.where(eq(databaseDump.organizationId, organizationId));
	return Number(row?.total ?? 0);
}

/* ------------------------------------------------------------------ parts */

/** Dumps a request is writing to or hashing right now, in this process. A second request for the same dump waits its turn. */
const busy = new Set<string>();

type PartRefusal = {
	status: 400 | 409 | 413 | 500 | 507;
	error: string;
	/** Bytes stored so far, so the uploader knows where to continue. */
	received: number;
};
export type PartResult = { ok: true; received: number } | ({ ok: false } & PartRefusal);

class PartTooLarge extends Error {}

const MAX_SIZE_TEXT = "8 GiB";

/**
 * Appends one part to a dump at `offset`, which must be exactly where the stored bytes end. The body is streamed to
 * disk and never held in memory. A part that was cut off leaves bytes behind that the row does not count; the next
 * part truncates them away before it writes.
 */
export async function appendPart(
	db: Database,
	config: Paths,
	row: DumpRow,
	offset: number,
	body: ReadableStream<Uint8Array>,
	declared: number | null,
): Promise<PartResult> {
	const refuse = (status: PartRefusal["status"], error: string): PartResult => ({
		ok: false,
		status,
		error,
		received: row.sizeBytes,
	});
	if (row.status !== "uploading") return refuse(409, "This dump is already complete.");
	if (offset !== row.sizeBytes) {
		return refuse(409, "This part does not continue where the upload stopped.");
	}
	const room = Math.min(DUMP_PART_MAX_BYTES, DUMP_MAX_BYTES - row.sizeBytes);
	if (room <= 0 || (declared !== null && declared > DUMP_MAX_BYTES - row.sizeBytes)) {
		return refuse(413, `The dump is larger than ${MAX_SIZE_TEXT}.`);
	}
	if (declared !== null && declared > DUMP_PART_MAX_BYTES) {
		return refuse(413, `One part may be at most ${DUMP_PART_MAX_BYTES} bytes.`);
	}
	const incoming = declared ?? room;
	if ((await storedDumpBytes(db, row.organizationId)) + incoming > ORG_DUMP_QUOTA_BYTES) {
		return refuse(
			413,
			"Your organization stores too many database dumps. Import or discard them first.",
		);
	}
	await mkdir(config.paths.dumps, { recursive: true, mode: 0o700 });
	const disk = await statfs(config.paths.dumps);
	if (disk.bavail * disk.bsize < incoming + DISK_RESERVE_BYTES) {
		return refuse(507, "The Berth server does not have enough free disk space for this dump.");
	}
	if (busy.has(row.id)) return refuse(409, "Another part of this dump is being stored. Try again.");
	busy.add(row.id);
	try {
		const path = dumpFilePath(config, row.id);
		// Whatever a cut-off part left beyond the counted bytes goes first; the first part starts a new file.
		if (offset === 0) await writeFile(path, "", { mode: 0o600 });
		else await truncate(path, offset);
		let written = 0;
		try {
			await pipeline(
				Readable.fromWeb(body as unknown as NodeReadableStream),
				async function* (source: AsyncIterable<Buffer>) {
					for await (const chunk of source) {
						written += chunk.length;
						if (written > room) throw new PartTooLarge();
						yield chunk;
					}
				},
				createWriteStream(path, { flags: "r+", start: offset, flush: true }),
			);
		} catch (err) {
			if (err instanceof PartTooLarge) {
				return row.sizeBytes + written > DUMP_MAX_BYTES
					? refuse(413, `The dump is larger than ${MAX_SIZE_TEXT}.`)
					: refuse(413, `One part may be at most ${DUMP_PART_MAX_BYTES} bytes.`);
			}
			log.warn(
				{ dumpId: row.id, err: err instanceof Error ? err.message : String(err) },
				"dump part aborted",
			);
			return refuse(400, "The upload was interrupted.");
		}
		if (written === 0) return refuse(400, "The request has no data in its body.");
		const [updated] = await db
			.update(databaseDump)
			.set({ sizeBytes: offset + written })
			.where(
				and(
					eq(databaseDump.id, row.id),
					eq(databaseDump.status, "uploading"),
					eq(databaseDump.sizeBytes, offset),
				),
			)
			.returning({ sizeBytes: databaseDump.sizeBytes });
		if (!updated) return refuse(409, "This dump was discarded while the part was being stored.");
		return { ok: true, received: updated.sizeBytes };
	} catch (err) {
		log.error({ err, dumpId: row.id }, "storing a dump part failed");
		return refuse(500, "The part could not be stored.");
	} finally {
		busy.delete(row.id);
	}
}

/* --------------------------------------------------------------- complete */

export type CompleteResult =
	| { ok: true; sizeBytes: number; sha256: string; format: string }
	| { ok: false; status: 400 | 409 | 415 | 500; error: string };

async function fileSha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/**
 * Ends an upload: checks that the stored bytes are what the row counted, recognises the format from the content,
 * refuses a file the database cannot be filled from (and removes it), then records size, digest and format and keeps
 * the dump for `DUMP_READY_TTL_HOURS`. Asking again for a dump that is already complete returns the same answer.
 */
export async function completeDump(
	db: Database,
	config: Paths,
	row: DumpRow,
	now = new Date(),
): Promise<CompleteResult> {
	if (row.status === "ready" && row.sha256 !== null && row.format !== null) {
		return { ok: true, sizeBytes: row.sizeBytes, sha256: row.sha256, format: row.format };
	}
	if (row.sizeBytes === 0) return { ok: false, status: 400, error: "Nothing was uploaded yet." };
	if (busy.has(row.id)) {
		return { ok: false, status: 409, error: "This dump is still being stored. Try again." };
	}
	busy.add(row.id);
	try {
		const path = dumpFilePath(config, row.id);
		const discard = async (status: 415 | 500, error: string): Promise<CompleteResult> => {
			await removeDump(db, config, row.id);
			return { ok: false, status, error };
		};
		const info = await stat(path).catch(() => null);
		if (!info?.isFile() || info.size !== row.sizeBytes) {
			return discard(500, "The stored parts of this dump are incomplete. Upload it again.");
		}
		const [target] = await db.select().from(service).where(eq(service.id, row.serviceId)).limit(1);
		if (!target) return discard(500, "The database this dump was for no longer exists.");
		const sniff = await inspectDumpFile(path);
		if (!sniff.ok) return discard(415, sniff.reason);
		const database = describeDatabase(target);
		const fit = dumpFit(sniff, { engine: database.engine, version: database.version });
		if (!fit.ok) return discard(415, fit.reason);
		const sha256 = await fileSha256(path);
		const [ready] = await db
			.update(databaseDump)
			.set({
				status: "ready",
				sha256,
				format: sniff.format,
				expiresAt: new Date(now.getTime() + DUMP_READY_TTL_HOURS * HOUR_MS),
			})
			.where(
				and(
					eq(databaseDump.id, row.id),
					eq(databaseDump.status, "uploading"),
					eq(databaseDump.sizeBytes, row.sizeBytes),
				),
			)
			.returning();
		if (!ready) {
			return { ok: false, status: 409, error: "This dump changed while it was being checked." };
		}
		await appendAudit(db, {
			organizationId: row.organizationId,
			actorType: "system",
			actorLabel: "dump-upload",
			action: "database.dump_ready",
			resourceType: "service",
			resourceId: row.serviceId,
			metadata: {
				dumpId: row.id,
				filename: row.filename,
				format: sniff.format,
				size: row.sizeBytes,
				sha256,
				openedBy: row.createdBy,
			},
		});
		return { ok: true, sizeBytes: row.sizeBytes, sha256, format: sniff.format };
	} catch (err) {
		log.error({ err, dumpId: row.id }, "completing a dump failed");
		return { ok: false, status: 500, error: "The dump could not be checked." };
	} finally {
		busy.delete(row.id);
	}
}

/* ----------------------------------------------------------------- grants */

/**
 * A short-lived permission for the database's node to download a complete dump for one import. The control plane
 * signs the returned reference into `job.import`; the gateway honours the grant only for that node. A dump has one
 * grant at a time: a new import replaces the grant of the one before.
 */
export async function createDumpGrant(
	db: Database,
	config: Paths,
	input: { dumpId: string; nodeId: string },
	now = new Date(),
): Promise<DumpRef> {
	const grantId = randomToken();
	const [row] = await db
		.update(databaseDump)
		.set({
			grantId,
			grantNodeId: input.nodeId,
			grantExpiresAt: new Date(now.getTime() + UPLOAD_GRANT_TTL_SEC * 1000),
			grantDownloads: 0,
		})
		.where(and(eq(databaseDump.id, input.dumpId), eq(databaseDump.status, "ready")))
		.returning();
	if (!row || row.sha256 === null) {
		throw new AppError("NOT_FOUND", "The dump file no longer exists. Upload it again.");
	}
	const file = await stat(dumpFilePath(config, row.id)).catch(() => null);
	if (!file?.isFile() || file.size !== row.sizeBytes) {
		throw new AppError(
			"RUNTIME_ERROR",
			"The stored copy of the dump file is missing or damaged. Upload it again.",
		);
	}
	return { grantId, sha256: row.sha256, sizeBytes: row.sizeBytes };
}

/** The grant of a dump ends with the import that asked for it, whatever the outcome. */
export async function revokeDumpGrant(db: Database, dumpId: string): Promise<void> {
	await db
		.update(databaseDump)
		.set({ grantId: null, grantNodeId: null, grantExpiresAt: null })
		.where(eq(databaseDump.id, dumpId));
}

/**
 * Spend one download of a grant for the node that presents it. One atomic statement checks the node, the expiry
 * and the download budget, so concurrent or replayed requests cannot exceed `UPLOAD_GRANT_MAX_DOWNLOADS`. Returns
 * null for every refusal; the caller answers all of them the same way.
 */
export async function consumeDumpGrant(
	db: Database,
	grantId: string,
	nodeId: string,
	now = new Date(),
): Promise<DumpRow | null> {
	const [row] = await db
		.update(databaseDump)
		.set({ grantDownloads: sql`${databaseDump.grantDownloads} + 1` })
		.where(
			and(
				eq(databaseDump.grantId, grantId),
				eq(databaseDump.grantNodeId, nodeId),
				eq(databaseDump.status, "ready"),
				sql`${databaseDump.grantExpiresAt} > ${now.toISOString()}::timestamptz`,
				lt(databaseDump.grantDownloads, UPLOAD_GRANT_MAX_DOWNLOADS),
			),
		)
		.returning();
	return row ?? null;
}

/* ---------------------------------------------------------------- cleanup */

export type DumpCleanupResult = { removed: number; strayFiles: number };

/**
 * Removes dumps past their time (an upload nobody finished, a complete dump nobody imported), except one a running
 * import is reading, and stored files whose row is gone.
 */
export async function cleanupDumps(
	db: Database,
	config: Paths,
	now = new Date(),
): Promise<DumpCleanupResult> {
	const expired = await db.select().from(databaseDump).where(lt(databaseDump.expiresAt, now));
	let removed = 0;
	for (const row of expired) {
		if (await importRunning(db, row.serviceId)) continue;
		if (!(await removeDump(db, config, row.id))) continue;
		removed++;
		await appendAudit(db, {
			organizationId: row.organizationId,
			actorType: "system",
			actorLabel: "dump-cleanup",
			action: "database.dump_delete",
			resourceType: "service",
			resourceId: row.serviceId,
			metadata: { dumpId: row.id, reason: "expired", status: row.status, size: row.sizeBytes },
		});
	}

	const names = await readdir(config.paths.dumps).catch(() => []);
	const files = names.flatMap((name) => {
		const id = DUMP_FILE_RE.exec(name)?.[1];
		return id ? [{ name, id }] : [];
	});
	if (files.length === 0) return { removed, strayFiles: 0 };
	const known = new Set(
		(
			await db
				.select({ id: databaseDump.id })
				.from(databaseDump)
				.where(
					inArray(
						databaseDump.id,
						files.map((f) => f.id),
					),
				)
		).map((r) => r.id),
	);
	let strayFiles = 0;
	for (const f of files) {
		if (known.has(f.id)) continue;
		const path = join(config.paths.dumps, f.name);
		const age = await stat(path).then(
			(s) => now.getTime() - s.mtimeMs,
			() => null,
		);
		if (age === null || age <= STRAY_FILE_MAX_AGE_MS) continue;
		await rm(path, { force: true });
		strayFiles++;
	}
	return { removed, strayFiles };
}

/** Hourly cleanup of dumps; `stop()` waits for a pass in progress. */
export function startDumpCleanup(
	db: Database,
	config: Paths,
	intervalMs = HOUR_MS,
): { stop(): Promise<void> } {
	let running: Promise<unknown> = Promise.resolve();
	const pass = () => {
		running = cleanupDumps(db, config).then(
			(r) => {
				if (r.removed + r.strayFiles > 0) log.info(r, "dump cleanup finished");
			},
			(err: unknown) => log.error({ err }, "dump cleanup failed"),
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
