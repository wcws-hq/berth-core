import { createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { Keyring } from "@wcws/crypto";
import { type Database, type DbOrTx, instanceSetting } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import { Encrypter } from "age-encryption";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "../../config";
import { ensureOrgKey } from "../backup/age";
import { type CronLimits, nextRunAfter, validateCron } from "../backup/cron";
import {
	buildDumpCommand,
	DUMP_MAX_BYTES,
	DUMP_TIMEOUT_MS,
	type DumpRunner,
	requirePgDump,
	spawnDump,
} from "./dump";

const log = getLogger("platform.backup");

/** One dump a day is the intended rhythm; anything more frequent is a mistake. */
const PLATFORM_CRON_LIMITS: CronLimits = {
	minIntervalMs: 60 * 60_000,
	noun: "Platform backups",
};
export const SCHEDULE_KEY = "platform.backup.schedule";
const MAX_KEEP = 60;
const DEFAULT_KEEP = 7;

export type PlatformBackupDeps = {
	db: Database;
	keyring: Keyring;
	config: Pick<Config, "dataDir" | "databaseUrl">;
	/** Replaces the process runner (tests). */
	run?: DumpRunner;
	/** Replaces the PATH the program is looked up in (tests). */
	pathVar?: string;
	maxBytes?: number;
	timeoutMs?: number;
	now?: () => Date;
};

export const platformBackupDir = (config: Pick<Config, "dataDir">): string =>
	join(config.dataDir, "backups", "platform");

const stamp = (d: Date): string =>
	d
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}Z$/, "Z");

/** `platform-<organization id>-<UTC time>.dump.age`; the only names this module ever reads, lists or deletes. */
const FILE_RE = /^platform-([A-Za-z0-9_-]{1,64})-(\d{8}T\d{6}Z)\.dump\.age$/;

export const backupFileName = (orgId: string, at: Date): string =>
	`platform-${orgId}-${stamp(at)}.dump.age`;

/** Aborts the stream with an error as soon as more than `limit` bytes pass, and holds the end until the dump succeeded. */
class DumpGuard extends Transform {
	private bytes = 0;

	constructor(
		private readonly limit: number,
		private readonly finished: Promise<void>,
	) {
		super();
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (err?: Error | null, data?: Buffer) => void,
	): void {
		this.bytes += chunk.length;
		if (this.bytes > this.limit) {
			done(
				new AppError(
					"RUNTIME_ERROR",
					"The database dump is larger than the platform backup limit.",
				),
			);
			return;
		}
		done(null, chunk);
	}

	// A dump that ends with an error must not look like a complete (but truncated) backup.
	override _flush(done: (err?: Error | null) => void): void {
		this.finished.then(
			() => done(),
			(err: unknown) => done(err instanceof Error ? err : new Error(String(err))),
		);
	}
}

export type EncryptedDump = {
	/** An age file holding a pg_dump custom-format archive. Errors, instead of ending, when the dump failed. */
	stream: Readable;
	abort(): void;
};

/**
 * Start `pg_dump` of the control-plane database and encrypt its output to the organization's age recipient while
 * it streams, so the plain dump never exists outside the pipe. The age key is created on first use, the same one
 * the other backups use (Backups, Encryption key). Throws a clear error when pg_dump is not installed.
 */
export async function startEncryptedDump(
	deps: PlatformBackupDeps,
	orgId: string,
): Promise<EncryptedDump> {
	const file = await requirePgDump(deps.pathVar);
	const { recipient } = await ensureOrgKey(deps.db, deps.keyring, orgId);
	const encrypter = new Encrypter();
	encrypter.addRecipient(recipient);
	const command = buildDumpCommand(deps.config.databaseUrl, file);
	const running = (deps.run ?? spawnDump)(command, {
		timeoutMs: deps.timeoutMs ?? DUMP_TIMEOUT_MS,
	});
	// The guard reports the outcome through the stream; a rejection nobody awaits is not an unhandled one.
	running.finished.catch(() => undefined);
	const guard = new DumpGuard(deps.maxBytes ?? DUMP_MAX_BYTES, running.finished);
	running.stdout.on("error", (err) => guard.destroy(err));
	running.stdout.pipe(guard);

	let encrypted: WebReadableStream<Uint8Array>;
	try {
		encrypted = (await encrypter.encrypt(
			Readable.toWeb(guard) as unknown as ReadableStream<Uint8Array>,
		)) as unknown as WebReadableStream<Uint8Array>;
	} catch (err) {
		running.abort();
		throw err;
	}
	const stream = Readable.fromWeb(encrypted);
	stream.on("close", () => {
		// The consumer went away (browser closed, disk full): do not leave the dump running.
		if (!stream.readableEnded) running.abort();
	});
	return { stream, abort: running.abort };
}

let busy = false;

/** True while a dump is running in this process. */
export const isBackupRunning = (): boolean => busy;

/** Only one dump runs at a time in this process: it is heavy, and two of them would only slow each other down. */
async function singleFlight<T>(work: () => Promise<T>): Promise<T> {
	if (busy)
		throw new AppError(
			"CONFLICT",
			"A platform backup is already running. Try again when it has finished.",
		);
	busy = true;
	try {
		return await work();
	} finally {
		busy = false;
	}
}

/** Mark the process as busy for the length of a streamed download; returns the release function. */
export function acquireDump(): () => void {
	if (busy)
		throw new AppError(
			"CONFLICT",
			"A platform backup is already running. Try again when it has finished.",
		);
	busy = true;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		busy = false;
	};
}

export type BackupFile = { name: string; sizeBytes: number; createdAt: string };

/** The backup files of one organization, newest first. A directory that does not exist yet is an empty list. */
export async function listBackups(
	config: Pick<Config, "dataDir">,
	orgId: string,
): Promise<BackupFile[]> {
	const dir = platformBackupDir(config);
	const names = await readdir(dir).catch((e: unknown) => {
		if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") return [];
		throw e;
	});
	const files: BackupFile[] = [];
	for (const name of names) {
		const match = FILE_RE.exec(name);
		if (!match || match[1] !== orgId) continue;
		const info = await stat(join(dir, name)).catch(() => null);
		if (info?.isFile())
			files.push({ name, sizeBytes: info.size, createdAt: info.mtime.toISOString() });
	}
	return files.sort((a, b) => b.name.localeCompare(a.name));
}

/** Delete the oldest backups of an organization beyond `keep`. Returns the names removed. */
export async function pruneBackups(
	config: Pick<Config, "dataDir">,
	orgId: string,
	keep: number,
): Promise<string[]> {
	const doomed = (await listBackups(config, orgId)).slice(Math.max(1, keep));
	for (const file of doomed) await rm(join(platformBackupDir(config), file.name), { force: true });
	return doomed.map((f) => f.name);
}

export async function deleteBackup(
	config: Pick<Config, "dataDir">,
	orgId: string,
	name: string,
): Promise<void> {
	const match = FILE_RE.exec(name);
	if (!match || match[1] !== orgId) throw new AppError("NOT_FOUND", "Backup not found");
	const path = join(platformBackupDir(config), name);
	if (!(await stat(path).catch(() => null))?.isFile())
		throw new AppError("NOT_FOUND", "Backup not found");
	await rm(path);
}

/**
 * Write one encrypted dump into `<data>/backups/platform/` (directory 0700, file 0600, written under a temporary
 * name and renamed when complete, so a listing never shows half a file), then apply the retention. The partial
 * file is removed when anything fails.
 */
export async function writeLocalBackup(
	deps: PlatformBackupDeps,
	orgId: string,
	keep: number,
): Promise<BackupFile> {
	return singleFlight(async () => {
		const dir = platformBackupDir(deps.config);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await chmod(dir, 0o700);
		const name = backupFileName(orgId, (deps.now ?? (() => new Date()))());
		const final = join(dir, name);
		const part = `${final}.part`;
		try {
			const dump = await startEncryptedDump(deps, orgId);
			await pipeline(dump.stream, createWriteStream(part, { flags: "wx", mode: 0o600 }));
			await rename(part, final);
		} catch (err) {
			await rm(part, { force: true });
			throw err;
		}
		const info = await stat(final);
		const removed = await pruneBackups(deps.config, orgId, keep);
		if (removed.length > 0)
			log.info({ orgId, removed: removed.length }, "pruned old platform backups");
		return { name, sizeBytes: info.size, createdAt: info.mtime.toISOString() };
	});
}

/* ------------------------------------------------------------------ schedule */

export const ScheduleInput = z.object({
	enabled: z.boolean(),
	cron: z.string().trim().min(1).max(100),
	keep: z.number().int().min(1).max(MAX_KEEP),
});
export type ScheduleInput = z.infer<typeof ScheduleInput>;

const StoredSchedule = ScheduleInput.extend({
	nextRunAt: z.string().nullable(),
	lastRunAt: z.string().nullable(),
	lastStatus: z.enum(["succeeded", "failed"]).nullable(),
	lastError: z.string().nullable(),
	lastFile: z.string().nullable(),
});
export type StoredSchedule = z.infer<typeof StoredSchedule>;

const NO_SCHEDULE: StoredSchedule = {
	enabled: false,
	cron: "17 3 * * *",
	keep: DEFAULT_KEEP,
	nextRunAt: null,
	lastRunAt: null,
	lastStatus: null,
	lastError: null,
	lastFile: null,
};

const scheduleWhere = (orgId: string) =>
	and(eq(instanceSetting.organizationId, orgId), eq(instanceSetting.key, SCHEDULE_KEY));

export async function getSchedule(db: DbOrTx, orgId: string): Promise<StoredSchedule> {
	const [row] = await db
		.select({ value: instanceSetting.value })
		.from(instanceSetting)
		.where(scheduleWhere(orgId))
		.limit(1);
	const parsed = StoredSchedule.safeParse(row?.value);
	return parsed.success ? parsed.data : NO_SCHEDULE;
}

async function writeSchedule(db: DbOrTx, orgId: string, value: StoredSchedule): Promise<void> {
	await db
		.insert(instanceSetting)
		.values({ organizationId: orgId, key: SCHEDULE_KEY, value })
		.onConflictDoUpdate({
			target: [instanceSetting.organizationId, instanceSetting.key],
			targetWhere: sql`organization_id is not null`,
			set: { value, updatedAt: new Date() },
		});
}

/** Validate and store the schedule. Enabling computes the next run from `now`; disabling clears it. */
export async function saveSchedule(
	db: Database,
	orgId: string,
	input: ScheduleInput,
	now: Date = new Date(),
): Promise<StoredSchedule> {
	const cron = validateCron(input.cron, now, PLATFORM_CRON_LIMITS);
	const previous = await getSchedule(db, orgId);
	const next: StoredSchedule = {
		...previous,
		enabled: input.enabled,
		cron,
		keep: input.keep,
		nextRunAt: input.enabled ? (nextRunAfter(cron, now)?.toISOString() ?? null) : null,
	};
	await writeSchedule(db, orgId, next);
	return next;
}

/** Record how the last run went and, when the schedule is still enabled, when the next one is due. */
export async function recordRun(
	db: Database,
	orgId: string,
	outcome: { status: "succeeded" | "failed"; error: string | null; file: string | null },
	now: Date,
): Promise<void> {
	const current = await getSchedule(db, orgId);
	await writeSchedule(db, orgId, {
		...current,
		lastRunAt: now.toISOString(),
		lastStatus: outcome.status,
		lastError: outcome.error,
		lastFile: outcome.file ?? current.lastFile,
	});
}
