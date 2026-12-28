import { open } from "node:fs/promises";
import { constants, gunzipSync } from "node:zlib";
import {
	type DatabaseEngine,
	type DumpFormat,
	dumpFormatsFor,
	importCompatibility,
} from "@wcws/shared";
import { databaseCatalog } from "@wcws/templates";

/**
 * Tells what an uploaded dump file is from its first bytes, never from its name, and whether it can be loaded into a
 * given database. Only formats the import job has a restore command for are accepted; everything else is refused with
 * a reason that says what to upload instead.
 */

/** Bytes read from the start of the file, and how much of a gzip is unpacked to look inside it. */
const HEAD_BYTES = 64 * 1024;
const INNER_BYTES = 8 * 1024;

const PG_CUSTOM_MAGIC = Buffer.from("PGDMP", "ascii");
/** `mongodump --archive` starts with the magic number 0x8199e26d, little-endian. */
const MONGO_ARCHIVE_MAGIC = Buffer.from([0x6d, 0xe2, 0x99, 0x81]);
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);
const TAR_MAGIC_OFFSET = 257;

/** Files people upload by mistake, by their first bytes, with what to do instead. */
const REFUSED: ReadonlyArray<{ magic: Buffer; offset: number; reason: string }> = [
	{
		magic: Buffer.from("REDIS", "ascii"),
		offset: 0,
		reason:
			"This is a Redis RDB file. Redis is imported from the running server: use a connection URL instead.",
	},
	{
		magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
		offset: 0,
		reason: "This is a zip archive. Unzip it and upload the dump file inside.",
	},
	{
		magic: Buffer.from("ustar", "ascii"),
		offset: TAR_MAGIC_OFFSET,
		reason:
			"This is a tar archive. For PostgreSQL make the dump with pg_dump --format=custom; for the others upload the dump file itself.",
	},
	{
		magic: Buffer.from("BZh", "ascii"),
		offset: 0,
		reason: "This file is compressed with bzip2. Upload it uncompressed or compressed with gzip.",
	},
	{
		magic: Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
		offset: 0,
		reason: "This file is compressed with xz. Upload it uncompressed or compressed with gzip.",
	},
	{
		magic: Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
		offset: 0,
		reason: "This file is compressed with zstd. Upload it uncompressed or compressed with gzip.",
	},
];

/** The database family a plain SQL dump says it came from, in its own header comment. */
type SqlDialect = "postgres" | "mysql" | "mariadb";

export type DumpSniff =
	| {
			ok: true;
			format: DumpFormat;
			/** Only for SQL dumps, and only when the dump's header names the tool that wrote it. */
			dialect: SqlDialect | null;
			/** Only for PostgreSQL SQL dumps: the server version the header names. */
			version: string | null;
	  }
	| { ok: false; reason: string };

const startsWith = (bytes: Buffer, magic: Buffer, offset = 0): boolean =>
	bytes.length >= offset + magic.length &&
	bytes.subarray(offset, offset + magic.length).equals(magic);

/** SQL text has no NUL bytes; every binary dump format has them within its first kilobytes. */
const looksLikeText = (bytes: Buffer): boolean => bytes.length > 0 && !bytes.includes(0);

function sqlFacts(text: string): { dialect: SqlDialect | null; version: string | null } {
	if (text.includes("PostgreSQL database dump")) {
		const version = /^-- Dumped from database version (\d+(?:\.\d+)*)/m.exec(text)?.[1] ?? null;
		return { dialect: "postgres", version };
	}
	// mariadb-dump opens with a sandbox-mode marker before its header comment; both tools then name themselves.
	if (/^-- MariaDB dump /m.test(text) || text.startsWith("/*M!999999")) {
		return { dialect: "mariadb", version: null };
	}
	if (/^-- MySQL dump /m.test(text)) return { dialect: "mysql", version: null };
	return { dialect: null, version: null };
}

const refuse = (reason: string): DumpSniff => ({ ok: false, reason });

const UNKNOWN =
	"Berth does not recognise this file as a database dump. Upload a pg_dump custom-format file, a plain SQL dump (optionally gzip-compressed) or a mongodump archive.";

/** The first bytes of what a gzip file holds, or null when it cannot be unpacked. */
function gunzipHead(head: Buffer): Buffer | null {
	try {
		// The head is a truncated gzip stream: a sync flush returns what could be unpacked so far.
		return gunzipSync(head, {
			finishFlush: constants.Z_SYNC_FLUSH,
			maxOutputLength: HEAD_BYTES * 64,
		}).subarray(0, INNER_BYTES);
	} catch {
		return null;
	}
}

/** What the first bytes of a file say it is. `head` is the start of the file, at most `HEAD_BYTES` long. */
export function sniffDump(head: Buffer): DumpSniff {
	if (head.length === 0) return refuse("The file is empty.");
	if (startsWith(head, PG_CUSTOM_MAGIC)) {
		return { ok: true, format: "pg-custom", dialect: null, version: null };
	}
	if (startsWith(head, MONGO_ARCHIVE_MAGIC)) {
		return { ok: true, format: "mongo-archive", dialect: null, version: null };
	}
	for (const r of REFUSED) if (startsWith(head, r.magic, r.offset)) return refuse(r.reason);
	if (startsWith(head, GZIP_MAGIC)) {
		const inner = gunzipHead(head);
		if (inner === null || inner.length === 0) {
			return refuse("This file looks like gzip but cannot be unpacked. It may be damaged.");
		}
		if (startsWith(inner, PG_CUSTOM_MAGIC)) {
			return refuse(
				"This is a gzip of a PostgreSQL custom-format dump. That format is already compressed: upload the dump file itself.",
			);
		}
		if (startsWith(inner, MONGO_ARCHIVE_MAGIC)) {
			return { ok: true, format: "mongo-archive-gz", dialect: null, version: null };
		}
		for (const r of REFUSED) if (startsWith(inner, r.magic, r.offset)) return refuse(r.reason);
		if (!looksLikeText(inner)) return refuse(UNKNOWN);
		return { ok: true, format: "sql-gz", ...sqlFacts(inner.toString("utf8")) };
	}
	const text = head.subarray(0, INNER_BYTES);
	if (!looksLikeText(text)) return refuse(UNKNOWN);
	return { ok: true, format: "sql", ...sqlFacts(text.toString("utf8")) };
}

/** Reads the start of a stored dump and says what it is. */
export async function inspectDumpFile(path: string): Promise<DumpSniff> {
	const file = await open(path, "r");
	try {
		const head = Buffer.alloc(HEAD_BYTES);
		const { bytesRead } = await file.read(head, 0, HEAD_BYTES, 0);
		return sniffDump(head.subarray(0, bytesRead));
	} finally {
		await file.close();
	}
}

const FORMAT_LABEL: Record<DumpFormat, string> = {
	"pg-custom": "a PostgreSQL custom-format dump",
	sql: "a plain SQL dump",
	"sql-gz": "a gzip-compressed SQL dump",
	"mongo-archive": "a mongodump archive",
	"mongo-archive-gz": "a gzip-compressed mongodump archive",
};

const DIALECT_ENGINES: Record<SqlDialect, readonly DatabaseEngine[]> = {
	postgres: ["postgres"],
	mysql: ["mysql", "mariadb"],
	mariadb: ["mysql", "mariadb"],
};

const DIALECT_LABEL: Record<SqlDialect, string> = {
	postgres: "PostgreSQL",
	mysql: "MySQL",
	mariadb: "MariaDB",
};

/**
 * Whether a recognised dump can be loaded into a database of `engine` at `version`, or the reason it cannot. A SQL
 * dump whose header names another database family is refused, and so is a PostgreSQL SQL dump of a newer major
 * version than the target, by the same rule as an import from a running server.
 */
export function dumpFit(
	sniff: Extract<DumpSniff, { ok: true }>,
	target: { engine: DatabaseEngine; version: string },
): { ok: true } | { ok: false; reason: string } {
	const label = databaseCatalog[target.engine].label;
	if (!dumpFormatsFor(target.engine).includes(sniff.format)) {
		return {
			ok: false,
			reason: `This file is ${FORMAT_LABEL[sniff.format]}, which cannot be loaded into a ${label} database.`,
		};
	}
	if (sniff.dialect !== null && !DIALECT_ENGINES[sniff.dialect].includes(target.engine)) {
		return {
			ok: false,
			reason: `This SQL dump was written by ${DIALECT_LABEL[sniff.dialect]} tools, so it cannot be loaded into a ${label} database.`,
		};
	}
	if (sniff.dialect === "postgres" && sniff.version !== null) {
		const fit = importCompatibility({ engine: "postgres", version: sniff.version }, target);
		if (!fit.ok) return fit;
	}
	return { ok: true };
}
