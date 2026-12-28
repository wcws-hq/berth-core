import { z } from "zod";
import type { DatabaseEngine } from "./spec";

/**
 * Database import: copying the data of another database server into a database Berth manages. The control plane
 * plans it and a node runs it in short-lived containers (`job.import`), one container per phase. These are the
 * parts both sides must agree on.
 */

/**
 * Phases of an import, each one container. `detect` and `probe` only read; `wipe` and `import` write to the target.
 * `check` and `discard` exist for an import from an uploaded dump file: `check` brings the file to the node and
 * proves it readable before anything is changed, `discard` removes it when the import ends before the copy.
 */
export const IMPORT_PHASES = [
	"detect",
	"probe",
	"check",
	"backup",
	"wipe",
	"import",
	"verify",
	"discard",
] as const;
export const ImportPhaseSchema = z.enum(IMPORT_PHASES);
export type ImportPhase = z.infer<typeof ImportPhaseSchema>;

/** Id of an import job. It becomes part of container and volume names on the node, so only these characters. */
export const JobIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const IMPORT_TIMEOUT_DEFAULT_SEC = 3600;
export const IMPORT_TIMEOUT_MIN_SEC = 60;
export const IMPORT_TIMEOUT_MAX_SEC = 6 * 3600;
/** The test connection and the safety backup and verification steps are short; a hung one is stopped after this. */
export const IMPORT_PROBE_TIMEOUT_SEC = 120;
export const IMPORT_VERIFY_TIMEOUT_SEC = 900;

/** Largest argument of the job command: the script. Scripts carry no secrets, only variable names. */
export const IMPORT_ARG_MAX = 64 * 1024;
/** Tables compared one by one after an import; the rest are counted but not compared. */
export const IMPORT_VERIFY_TABLE_CAP = 200;

/**
 * A line of job output that starts with this marker is a structured result for the control plane, not log text.
 * The node collects those lines and does not stream them.
 */
export const JOB_RESULT_MARKER = "@berth";
/** Result lines kept per job, and the longest one. */
export const JOB_RESULT_MAX_LINES = 4000;
export const JOB_RESULT_MAX_LINE_CHARS = 2048;

/** An image reference pinned by digest, so a moved tag cannot change what a node runs. */
export const PinnedImageSchema = z
	.string()
	.max(512)
	.regex(
		/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/,
		"must be pinned by digest (name@sha256:...)",
	);

export const ImportJobResultSchema = z.object({
	exitCode: z.number().int(),
	timedOut: z.boolean(),
	canceled: z.boolean(),
	durationMs: z.number().int().min(0),
	/** The structured result lines, marker removed, in the order they were printed. */
	results: z.array(z.string().max(JOB_RESULT_MAX_LINE_CHARS)).max(JOB_RESULT_MAX_LINES),
	/** Name of the volume that holds what the job wrote below `/work` (the safety backup), or null when none was kept. */
	volume: z.string().nullable(),
});
export type ImportJobResult = z.infer<typeof ImportJobResultSchema>;

/** Where a job sees its work volume. */
export const IMPORT_WORK_DIR = "/work";
/** Where a job sees the dump file of an import from an upload: one file, read-only, in a volume of its own. */
export const IMPORT_DUMP_DIR = "/dump";
export const IMPORT_DUMP_FILE = "dump";

/** How a source connection treats TLS: the client's own default, TLS required, or required and verified. */
export const IMPORT_TLS_MODES = ["default", "require", "verify"] as const;
export const ImportTlsSchema = z.enum(IMPORT_TLS_MODES);
export type ImportTls = z.infer<typeof ImportTlsSchema>;

/* ------------------------------------------------------------- compatibility */

export type ImportCompatibility = { ok: true; warnings: string[] } | { ok: false; reason: string };

const LABELS: Record<DatabaseEngine, string> = {
	postgres: "PostgreSQL",
	mysql: "MySQL",
	mariadb: "MariaDB",
	mongo: "MongoDB",
	redis: "Redis",
};

const SAME_FAMILY_NOTE =
	"Berth moves data between the same kind of database: PostgreSQL to PostgreSQL, MySQL and MariaDB in either direction, MongoDB to MongoDB and Redis to Redis.";

/** Leading numeric parts of a version string ("16.2 (Debian)" is [16, 2], "8.0.36-0ubuntu" is [8, 0, 36]). */
export function versionParts(version: string): number[] {
	const match = /\d+(?:\.\d+)*/.exec(version);
	return match ? match[0].split(".").map(Number) : [];
}

/** Negative when `a` is older than `b`, positive when newer, zero when equal over the first `depth` parts. */
function compareVersions(a: readonly number[], b: readonly number[], depth: number): number {
	for (let i = 0; i < depth; i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * Whether data of `source` may be copied into `target`. Only the same family is allowed, never guessed. A PostgreSQL
 * source with a newer major version than the target is refused (a dump of a newer server may use features an older
 * one lacks); for the other engines a newer source only produces a warning.
 */
export function importCompatibility(
	source: { engine: DatabaseEngine; version: string },
	target: { engine: DatabaseEngine; version: string },
): ImportCompatibility {
	const mysqlFamily = (e: DatabaseEngine) => e === "mysql" || e === "mariadb";
	const sameFamily =
		source.engine === target.engine || (mysqlFamily(source.engine) && mysqlFamily(target.engine));
	if (!sameFamily) {
		return {
			ok: false,
			reason: `A ${LABELS[source.engine]} database cannot be imported into a ${LABELS[target.engine]} database. ${SAME_FAMILY_NOTE}`,
		};
	}
	const src = versionParts(source.version);
	const dst = versionParts(target.version);
	const warnings: string[] = [];
	if (source.engine === "postgres") {
		if (compareVersions(src, dst, 1) > 0) {
			return {
				ok: false,
				reason: `The source is PostgreSQL ${src[0]}, newer than the target (PostgreSQL ${dst[0]}). A dump of a newer major version can use features an older server does not have, so Berth refuses it. Create the target with PostgreSQL ${src[0]} or newer.`,
			};
		}
		return { ok: true, warnings };
	}
	if (source.engine !== target.engine) {
		warnings.push(
			`${LABELS[source.engine]} and ${LABELS[target.engine]} are close but not identical. Column types, collations and stored routines written for one can fail on the other. The verification step shows what did not arrive.`,
		);
	}
	// MySQL and MariaDB version numbers are not comparable to each other, so only same-engine pairs are compared.
	if (source.engine === target.engine && compareVersions(src, dst, 2) > 0) {
		warnings.push(
			`The source (${LABELS[source.engine]} ${source.version}) is newer than the target (${LABELS[target.engine]} ${target.version}). Data written with newer features may not load.`,
		);
	}
	return { ok: true, warnings };
}

/* ------------------------------------------------------------------- state */

export const IMPORT_STATUSES = ["running", "succeeded", "failed", "canceled"] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];

/**
 * Where a running import is: `starting` (checks and the node call), then the phases that apply, then `done`.
 * `check` only happens for an import from an uploaded dump file.
 */
export const IMPORT_STAGES = [
	"starting",
	"check",
	"backup",
	"wipe",
	"import",
	"verify",
	"done",
] as const;
export type ImportStage = (typeof IMPORT_STAGES)[number];

/** What the operator chose. Stored with the import; never holds a credential. */
export const ImportOptionsSchema = z.object({
	/** Drop and recreate everything in the target database before the copy. */
	wipe: z.boolean(),
	/** Dump the target into the job's volume before the wipe, and only wipe when that finished. */
	safetyBackup: z.boolean(),
	timeoutSec: z.number().int().min(IMPORT_TIMEOUT_MIN_SEC).max(IMPORT_TIMEOUT_MAX_SEC),
	tls: ImportTlsSchema,
});
export type ImportOptions = z.infer<typeof ImportOptionsSchema>;

/** The safety backup of the target: which node and volume hold it, and the file inside the volume. */
export type ImportSafetyBackup = { nodeId: string; volume: string; path: string };

/** One table, collection or key count on both sides. `source` or `target` is null when that side lacks the object. */
export type ImportVerifyRow = {
	name: string;
	source: number | null;
	target: number | null;
	ok: boolean;
};

/**
 * The comparison after an import. `ok` is true only when every compared object matches on both sides. An import
 * from a dump file has no source to count: `sourceObjects` is null, every row's `source` is null, and the rows
 * list what arrived in the target.
 */
export type ImportVerification = {
	ok: boolean;
	/** What `sourceObjects` and `targetObjects` count. */
	objectLabel: "tables" | "collections" | "keys";
	sourceObjects: number | null;
	targetObjects: number;
	rows: ImportVerifyRow[];
	/** Objects beyond the comparison cap that were counted but not compared one by one. */
	omitted: number;
};

/* -------------------------------------------------------------------- dumps */

const MIB = 1024 * 1024;

/**
 * Largest dump file. A node writes the file into the job's volume as a one-entry tar stream, and a plain tar header
 * holds a size of at most eleven octal digits: 8 GiB minus one byte.
 */
export const DUMP_MAX_BYTES = 0o77777777777;
/** Largest body of one upload request. Small enough for reverse proxies that cap a request at 100 MB. */
export const DUMP_PART_MAX_BYTES = 32 * MIB;
/** How long the upload token of a dump accepts parts. */
export const DUMP_UPLOAD_TTL_SEC = 6 * 3600;
/** How long a complete dump is kept for an import before the cleanup job removes it. */
export const DUMP_READY_TTL_HOURS = 24;

/**
 * What a dump file is, told from its content. `pg-custom` is `pg_dump --format=custom`; `sql` and `sql-gz` are the
 * plain SQL of pg_dump, mysqldump or mariadb-dump; the `mongo-archive` pair is `mongodump --archive`, with `--gzip`
 * or without.
 */
export const DUMP_FORMATS = [
	"pg-custom",
	"sql",
	"sql-gz",
	"mongo-archive",
	"mongo-archive-gz",
] as const;
export const DumpFormatSchema = z.enum(DUMP_FORMATS);
export type DumpFormat = z.infer<typeof DumpFormatSchema>;

export const DUMP_STATUSES = ["uploading", "ready"] as const;
export type DumpStatus = (typeof DUMP_STATUSES)[number];

/** The dump formats a database of `engine` can be filled from. Empty for Redis, which is imported from a running server only. */
export function dumpFormatsFor(engine: DatabaseEngine): readonly DumpFormat[] {
	switch (engine) {
		case "postgres":
			return ["pg-custom", "sql", "sql-gz"];
		case "mysql":
		case "mariadb":
			return ["sql", "sql-gz"];
		case "mongo":
			return ["mongo-archive", "mongo-archive-gz"];
		case "redis":
			return [];
	}
}

/** What `job.import` carries so a node can fetch a dump. The grant is bound to one node and one import. */
export const DumpRefSchema = z.object({
	grantId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	sizeBytes: z.number().int().min(1).max(DUMP_MAX_BYTES),
});
export type DumpRef = z.infer<typeof DumpRefSchema>;

/** The dump an import reads, as stored with the import. Never a credential. */
export type ImportDumpSource = {
	filename: string | null;
	format: DumpFormat;
	sizeBytes: number;
	sha256: string;
};
