import type { Op } from "@wcws/shared";
import { AppError } from "@wcws/shared";

export type DbCredentials = Extract<Op, { kind: "backup.run" }>["db"];

export type CommandPlan = {
	argv: string[];
	/** Credentials travel here, never in argv. */
	env: Record<string, string>;
	stdin?: Buffer;
};

export type DumpPlan = CommandPlan & { extension: string };

// Same shape the spec enforces on DatabaseDescriptor; repeated here because the command
// carries unvalidated strings and these end up inside argv.
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

// Commands run inside the database container, so the server is always local to them.
const LOCAL_HOST = "127.0.0.1";
const PORTS = { postgres: 5432, mysql: 3306, mariadb: 3306, mongo: 27017 } as const;

function assertCredentials(db: DbCredentials): void {
	if (!IDENTIFIER_RE.test(db.databaseName)) {
		throw new AppError("BAD_REQUEST", "The database name is not a valid identifier.");
	}
	if (!IDENTIFIER_RE.test(db.username)) {
		throw new AppError("BAD_REQUEST", "The database user name is not a valid identifier.");
	}
	if (db.password.includes("\0"))
		throw new AppError("BAD_REQUEST", "The database password is invalid.");
}

function unsupported(): AppError {
	return new AppError(
		"BAD_REQUEST",
		"Backups are not supported for Redis. Use its own persistence (RDB/AOF) instead.",
	);
}

/** mongodump reads the password from a YAML file; /dev/stdin keeps it out of argv and out of the environment. */
function mongoPasswordConfig(password: string): Buffer {
	return Buffer.from(`password: ${JSON.stringify(password)}\n`, "utf8");
}

export function dumpPlan(db: DbCredentials): DumpPlan {
	if (db.engine === "redis") throw unsupported();
	assertCredentials(db);
	switch (db.engine) {
		case "postgres":
			return {
				argv: [
					"pg_dump",
					"-Fc",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.postgres}`,
					`--username=${db.username}`,
					`--dbname=${db.databaseName}`,
				],
				env: { PGPASSWORD: db.password },
				extension: "dump",
			};
		case "mysql":
			return {
				argv: [
					"mysqldump",
					"--single-transaction",
					"--routines",
					"--triggers",
					"--events",
					"--no-tablespaces",
					"--protocol=tcp",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.mysql}`,
					`--user=${db.username}`,
					db.databaseName,
				],
				env: { MYSQL_PWD: db.password },
				extension: "sql",
			};
		case "mariadb":
			return {
				argv: [
					"mariadb-dump",
					"--single-transaction",
					"--routines",
					"--triggers",
					"--events",
					"--protocol=tcp",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.mariadb}`,
					`--user=${db.username}`,
					db.databaseName,
				],
				env: { MYSQL_PWD: db.password },
				extension: "sql",
			};
		case "mongo":
			return {
				argv: [
					"mongodump",
					"--archive",
					"--gzip",
					"--config=/dev/stdin",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.mongo}`,
					`--username=${db.username}`,
					"--authenticationDatabase=admin",
					`--db=${db.databaseName}`,
				],
				env: {},
				stdin: mongoPasswordConfig(db.password),
				extension: "archive.gz",
			};
	}
}

/** The decrypted dump is attached to stdin by the caller. */
export function restorePlan(db: DbCredentials): CommandPlan {
	if (db.engine === "redis") throw unsupported();
	assertCredentials(db);
	switch (db.engine) {
		case "postgres":
			return {
				// One transaction: a failed restore leaves the database as it was.
				argv: [
					"pg_restore",
					"--single-transaction",
					"--clean",
					"--if-exists",
					"--no-owner",
					"--no-acl",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.postgres}`,
					`--username=${db.username}`,
					`--dbname=${db.databaseName}`,
				],
				env: { PGPASSWORD: db.password },
			};
		case "mysql":
			return {
				argv: [
					"mysql",
					"--protocol=tcp",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.mysql}`,
					`--user=${db.username}`,
					db.databaseName,
				],
				env: { MYSQL_PWD: db.password },
			};
		case "mariadb":
			return {
				argv: [
					"mariadb",
					"--protocol=tcp",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.mariadb}`,
					`--user=${db.username}`,
					db.databaseName,
				],
				env: { MYSQL_PWD: db.password },
			};
		case "mongo":
			return {
				// Known exception to "credentials never in argv": stdin carries the archive, so the
				// YAML-from-stdin trick used for mongodump is unavailable and mongo tools read no
				// password from the environment. The argv is only visible inside the database
				// container, which already holds this password in its own environment.
				argv: [
					"mongorestore",
					"--archive",
					"--gzip",
					"--drop",
					`--host=${LOCAL_HOST}`,
					`--port=${PORTS.mongo}`,
					`--username=${db.username}`,
					`--password=${db.password}`,
					"--authenticationDatabase=admin",
					`--nsInclude=${db.databaseName}.*`,
				],
				env: {},
			};
	}
}
