import { DUMP_MAX_BYTES, DUMP_UPLOAD_TTL_SEC, type DumpFormat, dumpFormatsFor } from "@wcws/shared";
import type { EngineId } from "./database-model";

/** An engine whose databases can be filled from a dump file. Redis is imported from a running server only. */
export type DumpEngine = Exclude<EngineId, "redis">;

export const acceptsDump = (engine: EngineId): engine is DumpEngine =>
	dumpFormatsFor(engine).length > 0;

const MAX_GIB = Math.round(DUMP_MAX_BYTES / 1024 ** 3);
export const DUMP_SIZE_LIMIT = `Up to ${MAX_GIB} GiB.`;
export const DUMP_UPLOAD_HOURS = DUMP_UPLOAD_TTL_SEC / 3600;

const SQL_DUMP = "Plain SQL from mysqldump or mariadb-dump, optionally gzip-compressed.";

/** One line per engine saying which files the upload takes. */
export const DUMP_ACCEPTED: Record<DumpEngine, string> = {
	postgres: "A pg_dump custom-format file, or plain SQL, optionally gzip-compressed.",
	mysql: SQL_DUMP,
	mariadb: SQL_DUMP,
	mongo: "A mongodump archive, with or without --gzip.",
};

export const DUMP_FORMAT_LABEL: Record<DumpFormat, string> = {
	"pg-custom": "pg_dump custom format",
	sql: "Plain SQL",
	"sql-gz": "Plain SQL, gzip-compressed",
	"mongo-archive": "mongodump archive",
	"mongo-archive-gz": "mongodump archive, gzip-compressed",
};

/** Why this file cannot be uploaded, or null. Checked before anything is created on the server. */
export function dumpFileProblem(file: { size: number }): string | null {
	if (file.size === 0) return "This file is empty.";
	if (file.size > DUMP_MAX_BYTES) return `This file is larger than ${MAX_GIB} GiB.`;
	return null;
}

const PG_DUMP = "pg_dump --format=custom --no-owner --no-privileges";
const sqlDump = (tool: "mysqldump" | "mariadb-dump") =>
	`${tool} --single-transaction --routines --triggers --events --hex-blob --no-tablespaces`;

/** The dump command of each engine: against a reachable server, and inside a Docker container. */
const DUMP_COMMAND: Record<DumpEngine, { connection: string; docker: string }> = {
	postgres: {
		connection: `${PG_DUMP} "postgresql://USER:PASSWORD@HOST:5432/DATABASE"`,
		docker: `docker exec CONTAINER ${PG_DUMP} -U USER DATABASE`,
	},
	mysql: {
		connection: `${sqlDump("mysqldump")} -h HOST -u USER -p DATABASE | gzip`,
		docker: `docker exec -e MYSQL_PWD=PASSWORD CONTAINER ${sqlDump("mysqldump")} -u USER DATABASE | gzip`,
	},
	mariadb: {
		connection: `${sqlDump("mariadb-dump")} -h HOST -u USER -p DATABASE | gzip`,
		docker: `docker exec -e MYSQL_PWD=PASSWORD CONTAINER ${sqlDump("mariadb-dump")} -u USER DATABASE | gzip`,
	},
	mongo: {
		connection: 'mongodump --uri="mongodb://USER:PASSWORD@HOST:27017/DATABASE" --archive --gzip',
		docker:
			"docker exec CONTAINER mongodump --username USER --password PASSWORD --authenticationDatabase admin --db DATABASE --archive --gzip",
	},
};

/** What `importDumpCreate` hands out for an upload from another machine. */
export interface DumpUploadTarget {
	scriptUrl: string;
	uploadUrl: string;
	token: string;
}

/**
 * The commands to run on the old server: one fetches the upload script, then one of `variants` dumps the database
 * and pipes it to Berth. The words in capitals are for the operator to replace.
 */
export function dumpCommands(
	engine: DumpEngine,
	target: DumpUploadTarget,
): { fetch: string; variants: ReadonlyArray<{ label: string; command: string }> } {
	const upload = ` | BERTH_UPLOAD_TOKEN=${target.token} sh berth-upload.sh ${target.uploadUrl}`;
	const dump = DUMP_COMMAND[engine];
	return {
		fetch: `curl -fsSL ${target.scriptUrl} -o berth-upload.sh`,
		variants: [
			{ label: "Connection", command: dump.connection + upload },
			{ label: "Docker container", command: dump.docker + upload },
		],
	};
}
