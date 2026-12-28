import {
	AppError,
	type DatabaseEngine,
	type DumpFormat,
	IMPORT_DUMP_DIR,
	IMPORT_DUMP_FILE,
	IMPORT_VERIFY_TABLE_CAP,
	IMPORT_WORK_DIR,
	type ImportTls,
} from "@wcws/shared";
import { DETECT_IMAGE, databaseClientImage, databaseProbeImage } from "@wcws/templates";
import { DETECT_SCRIPT, REDIS_SCRIPT } from "./import-node-scripts";

/**
 * What a node runs for each phase of a database import. Every credential travels in the container's environment
 * (`SRC_*` for the source, `DST_*` for the target); the command lines name variables, never values, so `ps`, the
 * node's logs and the audit log cannot show a password. Each phase is one short container, so the order of
 * phases (safety backup completes before the wipe starts) is decided by the control plane, not by a script.
 */

export type ImportEndpoint = {
	host: string;
	port: number;
	username: string;
	password: string;
	database: string;
	tls: ImportTls;
	/** MongoDB only: the database the user is defined in. */
	authSource: string | null;
};

export type PhasePlan = {
	image: string;
	command: string[];
	env: Record<string, string>;
	workVolume: boolean;
	memoryMiB: number;
	/** Every credential the plan carries, in each form it can show up in output, so a log line can be cleaned. */
	secrets: string[];
};

export const SAFETY_BACKUP_FILE: Record<DatabaseEngine, string> = {
	postgres: "safety-backup.dump",
	mysql: "safety-backup.sql",
	mariadb: "safety-backup.sql",
	mongo: "safety-backup.archive",
	redis: "safety-backup.rdb",
};

const MEMORY_MIB = {
	detect: 256,
	probe: 512,
	check: 512,
	backup: 1024,
	wipe: 512,
	import: 2048,
	verify: 1024,
	discard: 128,
};

/** Phases that run the engine's own tools; `detect` runs the same Node program whatever the engine. */
type EnginePhase = "probe" | "backup" | "wipe" | "import" | "verify";

/** Where a job finds the dump file of an import from an upload. */
const DUMP_PATH = `${IMPORT_DUMP_DIR}/${IMPORT_DUMP_FILE}`;

/** Writes the dump to standard output as the text or archive the restore tool reads. */
const dumpReader = (format: DumpFormat): string =>
	format.endsWith("-gz") ? `gzip -dc "${DUMP_PATH}"` : `cat "${DUMP_PATH}"`;

/**
 * A backtick for quoting a MySQL identifier inside a double-quoted shell string. Unescaped, the shell would run the
 * identifier as a command and put its output there.
 */
const BT = "\\`";

/* ---------------------------------------------------------------- environment */

const bracketed = (host: string): string => (host.includes(":") ? `[${host}]` : host);

function mongoUri(e: ImportEndpoint, source: boolean): string {
	const auth =
		e.username === "" ? "" : `${encodeURIComponent(e.username)}:${encodeURIComponent(e.password)}@`;
	const params = ["directConnection=true"];
	if (source) params.push("readPreference=secondaryPreferred");
	if (e.username !== "") params.push(`authSource=${encodeURIComponent(e.authSource ?? "admin")}`);
	if (e.tls !== "default") params.push("tls=true");
	if (e.tls === "require") params.push("tlsAllowInvalidCertificates=true");
	return `mongodb://${auth}${bracketed(e.host)}:${e.port}/?${params.join("&")}`;
}

const PG_SSLMODE: Record<ImportTls, string> = {
	default: "prefer",
	require: "require",
	verify: "verify-full",
};

function mysqlTlsArgs(tool: "mysql" | "mariadb", tls: ImportTls, internal: boolean): string {
	// MySQL's default login (caching_sha2_password) refuses a plain connection unless the client may ask the server
	// for its public key. A database nothing has logged in to yet, the usual target of an import, needs that.
	if (internal) {
		return tool === "mysql" ? "--ssl-mode=DISABLED --get-server-public-key" : "--skip-ssl";
	}
	if (tls === "default") return "";
	if (tool === "mysql")
		return tls === "require" ? "--ssl-mode=REQUIRED" : "--ssl-mode=VERIFY_IDENTITY";
	return tls === "require"
		? "--ssl --skip-ssl-verify-server-cert"
		: "--ssl --ssl-verify-server-cert";
}

/** The variables of one side, in the dialect of the tool that reads them. `source` false is the Berth database itself. */
function endpointEnv(
	prefix: "SRC" | "DST",
	tool: DatabaseEngine,
	e: ImportEndpoint,
): Record<string, string> {
	const env: Record<string, string> = {
		[`${prefix}_HOST`]: e.host,
		[`${prefix}_PORT`]: String(e.port),
		[`${prefix}_USER`]: e.username,
		[`${prefix}_PASSWORD`]: e.password,
		[`${prefix}_DB`]: e.database,
	};
	const internal = prefix === "DST";
	switch (tool) {
		case "postgres":
			env[`${prefix}_SSLMODE`] = internal ? "disable" : PG_SSLMODE[e.tls];
			break;
		case "mysql":
		case "mariadb":
			env[`${prefix}_TLS_ARGS`] = mysqlTlsArgs(tool, e.tls, internal);
			break;
		case "mongo":
			env[`${prefix}_URI`] = mongoUri(e, !internal);
			break;
		case "redis":
			env[`${prefix}_TLS`] = internal ? "default" : e.tls;
			break;
	}
	return env;
}

/** Credentials as they can appear in output: raw, URL-encoded, and inside the connection URI. */
function secretsOf(env: Record<string, string>, endpoints: readonly ImportEndpoint[]): string[] {
	const out = new Set<string>();
	for (const e of endpoints) {
		if (e.password === "") continue;
		out.add(e.password);
		out.add(encodeURIComponent(e.password));
	}
	for (const [name, value] of Object.entries(env)) if (name.endsWith("_URI")) out.add(value);
	return [...out];
}

/* ------------------------------------------------------------------ scripts */

const BASH_PRELUDE = "set -eo pipefail\n";

const bash = (script: string): string[] => ["bash", "-c", `${BASH_PRELUDE}${script}`];

function backupTail(engine: DatabaseEngine): string {
	const file = `${IMPORT_WORK_DIR}/${SAFETY_BACKUP_FILE[engine]}`;
	return [
		`[ -s "${file}" ]`,
		`size=$(wc -c < "${file}" | tr -d ' ')`,
		`printf '@berth backup\\t%s\\t%s\\n' "${file}" "$size"`,
	].join("\n");
}

/**
 * A job can die without the database being told: its container and its network are removed while data is still on
 * the way, and the packet that closes the connection is lost. The session then stays, with its transaction and its
 * locks, and the next import of the same database waits on it ("Copying the data" for as long as the import may
 * take). By default a server notices a silent peer after two hours (PostgreSQL) or eight (MySQL, MariaDB).
 *
 * So every session a job opens on the Berth database asks that database to give up on a silent connection soon.
 * The source is left alone: a connection pooler in front of it may refuse a session option it does not know.
 *
 * PostgreSQL probes the connection: 15 seconds of silence, then three probes five seconds apart. A live peer always
 * answers a probe, whatever its tool is doing.
 */
const PG_DST_OPTIONS =
	"-c tcp_keepalives_idle=15 -c tcp_keepalives_interval=5 -c tcp_keepalives_count=3";

/**
 * MySQL and MariaDB have no such probe per session, only a limit on how long they wait for the next statement. A
 * load sends its statements back to back, so five minutes is far beyond a healthy pause: it is what one statement
 * of some tens of megabytes needs to arrive from a slow source.
 */
const MYSQL_DST_IDLE_SEC = 300;

const PG_PRELUDE = [
	`src() { PGHOST="$SRC_HOST" PGPORT="$SRC_PORT" PGUSER="$SRC_USER" PGPASSWORD="$SRC_PASSWORD" PGDATABASE="$SRC_DB" PGSSLMODE="$SRC_SSLMODE" PGCONNECT_TIMEOUT=20 "$@"; }`,
	`dst() { PGHOST="$DST_HOST" PGPORT="$DST_PORT" PGUSER="$DST_USER" PGPASSWORD="$DST_PASSWORD" PGDATABASE="$DST_DB" PGSSLMODE="$DST_SSLMODE" PGCONNECT_TIMEOUT=20 PGOPTIONS="${PG_DST_OPTIONS}" "$@"; }`,
].join("\n");

const PG_USER_TABLES = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND NOT c.relispartition AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;

function postgresScript(phase: EnginePhase, file: DumpFormat | null): string {
	switch (phase) {
		case "probe":
			return [
				PG_PRELUDE,
				`q() { src psql -X -q -At -v ON_ERROR_STOP=1 -c "$1"; }`,
				`version=$(q 'SHOW server_version')`,
				`size=$(q 'SELECT pg_database_size(current_database())')`,
				`tables=$(q "SELECT count(*) ${PG_USER_TABLES}")`,
				`set -- $version`,
				`printf '@berth info\\tpostgres\\t%s\\t%s\\t%s\\n' "$1" "$size" "$tables"`,
			].join("\n");
		case "backup":
			return [
				PG_PRELUDE,
				`file="${IMPORT_WORK_DIR}/${SAFETY_BACKUP_FILE.postgres}"`,
				`rm -f "$file"`,
				`echo "Dumping the target database before anything is changed."`,
				`dst pg_dump --format=custom --no-owner --no-privileges --verbose --file="$file"`,
				backupTail("postgres"),
			].join("\n");
		case "wipe":
			return [
				PG_PRELUDE,
				`echo "Emptying the target database."`,
				`dst psql -X -q -v ON_ERROR_STOP=1 <<'SQL'`,
				`DO $$`,
				`DECLARE s text;`,
				`BEGIN`,
				`  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' LOOP`,
				`    EXECUTE format('DROP SCHEMA %I CASCADE', s);`,
				`  END LOOP;`,
				`  CREATE SCHEMA public;`,
				`  GRANT USAGE ON SCHEMA public TO PUBLIC;`,
				`END $$;`,
				`SQL`,
			].join("\n");
		case "import":
			if (file !== null) {
				return [
					PG_PRELUDE,
					`echo "Loading the dump file into $DST_DB."`,
					file === "pg-custom"
						? `dst pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --verbose --dbname="$DST_DB" "${DUMP_PATH}"`
						: `${dumpReader(file)} | dst psql -X -q -v ON_ERROR_STOP=1 --single-transaction -f -`,
				].join("\n");
			}
			return [
				PG_PRELUDE,
				`echo "Copying $SRC_DB from $SRC_HOST into $DST_DB."`,
				`src pg_dump --no-owner --no-privileges --verbose | dst psql -X -q -v ON_ERROR_STOP=1 --single-transaction -f -`,
			].join("\n");
		case "verify":
			return [
				PG_PRELUDE,
				`counts() {`,
				`  side=$1; shift`,
				`  "$@" psql -X -q -At -v ON_ERROR_STOP=1 -v side="$side" -v cap="$IMPORT_CAP" <<'SQL'`,
				`SELECT '@berth objects' || E'\\t' || :'side' || E'\\t' || count(*) ${PG_USER_TABLES};`,
				`SELECT format('SELECT %L || E''\\t'' || %L || E''\\t'' || %L || E''\\t'' || count(*) FROM %I.%I', '@berth count', :'side', n.nspname || '.' || c.relname, n.nspname, c.relname) ${PG_USER_TABLES} ORDER BY n.nspname, c.relname LIMIT :cap`,
				`\\gexec`,
				`SQL`,
				`}`,
				...(file === null ? [`counts src src`] : []),
				`counts dst dst`,
			].join("\n");
	}
}

/** DEFINER clauses name accounts of the old server; the target user cannot create objects for them. */
const STRIP_DEFINER = `sed -E '/^(\\/\\*!|CREATE )/ s#DEFINER=[^ */]*##g'`;

function mysqlScript(
	tool: "mysql" | "mariadb",
	phase: EnginePhase,
	file: DumpFormat | null,
): string {
	const dump = tool === "mysql" ? "mysqldump" : "mariadb-dump";
	const dumpExtra = tool === "mysql" ? " --set-gtid-purged=OFF --column-statistics=0" : "";
	const conn = (side: "SRC" | "DST", program: string, extra = "") =>
		`MYSQL_PWD="$${side}_PASSWORD" ${program} --protocol=TCP -h "$${side}_HOST" -P "$${side}_PORT" -u "$${side}_USER" $${side}_TLS_ARGS --connect-timeout=20 --max-allowed-packet=256M ${extra}"$@"`;
	// The dump tools of MySQL 8.0 and of MariaDB take no command to run at connect, so only the client is covered.
	const giveUpWhenSilent = `--init-command="SET SESSION wait_timeout=${MYSQL_DST_IDLE_SEC}" `;
	const prelude = [
		`sql_src() { ${conn("SRC", tool)}; }`,
		`sql_dst() { ${conn("DST", tool, giveUpWhenSilent)}; }`,
		`dump_src() { ${conn("SRC", dump)}; }`,
		`dump_dst() { ${conn("DST", dump)}; }`,
	].join("\n");
	const dumpFlags = `--single-transaction --routines --triggers --events --hex-blob --no-tablespaces --default-character-set=utf8mb4${dumpExtra}`;
	const baseTables = `FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`;
	switch (phase) {
		case "probe":
			return [
				prelude,
				`version=$(sql_src -N -B -D "$SRC_DB" -e 'SELECT VERSION()')`,
				`engine=mysql`,
				`case "$version" in *MariaDB*) engine=mariadb;; esac`,
				`size=$(sql_src -N -B -D "$SRC_DB" -e 'SELECT COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema = DATABASE()')`,
				`tables=$(sql_src -N -B -D "$SRC_DB" -e "SELECT COUNT(*) ${baseTables}")`,
				`set -- $version`,
				`printf '@berth info\\t%s\\t%s\\t%s\\t%s\\n' "$engine" "$1" "$size" "$tables"`,
			].join("\n");
		case "backup":
			return [
				prelude,
				`file="${IMPORT_WORK_DIR}/${SAFETY_BACKUP_FILE[tool]}"`,
				`rm -f "$file"`,
				`echo "Dumping the target database before anything is changed."`,
				`dump_dst ${dumpFlags} "$DST_DB" > "$file"`,
				backupTail(tool),
			].join("\n");
		case "wipe":
			return [
				prelude,
				`echo "Emptying the target database."`,
				`sql_dst -e "DROP DATABASE IF EXISTS ${BT}$DST_DB${BT}; CREATE DATABASE ${BT}$DST_DB${BT}"`,
			].join("\n");
		case "import":
			if (file !== null) {
				return [
					prelude,
					`echo "Loading the dump file into $DST_DB."`,
					`${dumpReader(file)} | ${STRIP_DEFINER} | sql_dst --default-character-set=utf8mb4 -D "$DST_DB"`,
				].join("\n");
			}
			return [
				prelude,
				`echo "Copying $SRC_DB from $SRC_HOST into $DST_DB."`,
				`dump_src ${dumpFlags} --skip-add-drop-table "$SRC_DB" \\`,
				` | ${STRIP_DEFINER} \\`,
				` | sql_dst --default-character-set=utf8mb4 -D "$DST_DB"`,
			].join("\n");
		case "verify":
			return [
				prelude,
				`counts() {`,
				`  side=$1; run=$2; db=$3`,
				`  n=$($run -N -B -D "$db" -e "SELECT COUNT(*) ${baseTables}")`,
				`  printf '@berth objects\\t%s\\t%s\\n' "$side" "$n"`,
				`  $run -N -B -D "$db" -e "SELECT table_name ${baseTables} ORDER BY table_name LIMIT $IMPORT_CAP" | while IFS= read -r t; do`,
				`    c=$($run -N -B -D "$db" -e "SELECT COUNT(*) FROM ${BT}$t${BT}")`,
				`    printf '@berth count\\t%s\\t%s\\t%s\\n' "$side" "$t" "$c"`,
				`  done`,
				`}`,
				...(file === null ? [`counts src sql_src "$SRC_DB"`] : []),
				`counts dst sql_dst "$DST_DB"`,
			].join("\n");
	}
}

/** Writes the connection URIs to files in the job's private `/tmp`: the mongo tools take a password only that way, never as an argument. */
const mongoConfig = (sides: ReadonlyArray<"src" | "dst">): string =>
	[
		`umask 077`,
		...sides.map((s) => `printf 'uri: "%s"\\n' "$${s.toUpperCase()}_URI" > /tmp/${s}.yml`),
	].join("\n");

function mongoScript(phase: EnginePhase, file: DumpFormat | null): string {
	switch (phase) {
		case "probe":
			return [
				`mongosh --quiet --nodb --eval '`,
				`const d = connect(process.env.SRC_URI).getSiblingDB(process.env.SRC_DB);`,
				`const stats = d.stats();`,
				`const names = d.getCollectionNames().filter((n) => !n.startsWith("system."));`,
				`print("@berth info\\tmongo\\t" + d.version() + "\\t" + (Number(stats.dataSize) + Number(stats.indexSize)) + "\\t" + names.length);`,
				`'`,
			].join("\n");
		case "backup":
			return [
				mongoConfig(["dst"]),
				`file="${IMPORT_WORK_DIR}/${SAFETY_BACKUP_FILE.mongo}"`,
				`rm -f "$file"`,
				`echo "Dumping the target database before anything is changed."`,
				`mongodump --config=/tmp/dst.yml --db="$DST_DB" --gzip --archive="$file"`,
				backupTail("mongo"),
			].join("\n");
		case "wipe":
			return [
				`echo "Emptying the target database."`,
				`mongosh --quiet --nodb --eval '`,
				`const r = connect(process.env.DST_URI).getSiblingDB(process.env.DST_DB).dropDatabase();`,
				`if (!r || r.ok !== 1) { print("dropDatabase answered " + JSON.stringify(r)); quit(1); }`,
				`'`,
			].join("\n");
		case "import":
			if (file !== null) {
				// The archive names the database it was taken from; every collection goes into the target database instead.
				return [
					mongoConfig(["dst"]),
					`echo "Loading the dump file into $DST_DB."`,
					`mongorestore --config=/tmp/dst.yml --archive="${DUMP_PATH}"${file === "mongo-archive-gz" ? " --gzip" : ""} --nsFrom='$db$.$coll$' --nsTo="$DST_DB.\\$coll\\$"`,
				].join("\n");
			}
			return [
				mongoConfig(["src", "dst"]),
				`echo "Copying $SRC_DB from $SRC_HOST into $DST_DB."`,
				`mongodump --config=/tmp/src.yml --db="$SRC_DB" --archive \\`,
				` | mongorestore --config=/tmp/dst.yml --archive --nsFrom="$SRC_DB.*" --nsTo="$DST_DB.*"`,
			].join("\n");
		case "verify":
			return [
				`mongosh --quiet --nodb --eval '`,
				`const cap = Number(process.env.IMPORT_CAP);`,
				`function side(label, uri, name) {`,
				`  const d = connect(uri).getSiblingDB(name);`,
				`  const names = d.getCollectionNames().filter((n) => !n.startsWith("system.")).sort();`,
				`  print("@berth objects\\t" + label + "\\t" + names.length);`,
				`  for (const n of names.slice(0, cap)) print("@berth count\\t" + label + "\\t" + n + "\\t" + d.getCollection(n).countDocuments({}));`,
				`}`,
				...(file === null ? [`side("src", process.env.SRC_URI, process.env.SRC_DB);`] : []),
				`side("dst", process.env.DST_URI, process.env.DST_DB);`,
				`'`,
			].join("\n");
	}
}

function scriptFor(engine: DatabaseEngine, phase: EnginePhase, file: DumpFormat | null): string[] {
	switch (engine) {
		case "postgres":
			return bash(postgresScript(phase, file));
		case "mysql":
		case "mariadb":
			return bash(mysqlScript(engine, phase, file));
		case "mongo":
			return bash(mongoScript(phase, file));
		case "redis":
			return ["node", "-e", REDIS_SCRIPT];
	}
}

/** The client image for a database of `engine` at `version`, or a refusal that names the version. */
function clientImage(engine: DatabaseEngine, version: string): string {
	const image = databaseClientImage(engine, version);
	if (image === null) {
		throw new AppError(
			"BAD_REQUEST",
			`Berth has no import tools for version ${version} of this database.`,
		);
	}
	return image;
}

/* --------------------------------------------------------------------- plans */

/** Tells what kind of server answers on the source's port. Needs no credentials and no database tools. */
export function planDetect(source: Pick<ImportEndpoint, "host" | "port">): PhasePlan {
	return {
		image: DETECT_IMAGE,
		command: ["node", "-e", DETECT_SCRIPT],
		env: { SRC_HOST: source.host, SRC_PORT: String(source.port) },
		workVolume: false,
		memoryMiB: MEMORY_MIB.detect,
		secrets: [],
	};
}

/** Reads version, size and object count of the source with the client tools of its own engine. */
export function planProbe(engine: DatabaseEngine, source: ImportEndpoint): PhasePlan {
	const env = {
		...endpointEnv("SRC", engine, source),
		...(engine === "redis" ? { BERTH_MODE: "probe" } : {}),
	};
	return {
		image: databaseProbeImage(engine),
		command: scriptFor(engine, "probe", null),
		env,
		workVolume: false,
		memoryMiB: MEMORY_MIB.probe,
		secrets: secretsOf(env, [source]),
	};
}

/** Where the data comes from: a server the job connects to, or the dump file the node put into the job's dump volume. */
type PlanSource = ImportEndpoint | { dump: DumpFormat };

export type TargetPlanInput = {
	/** The Berth database: its engine decides the tools, its version the client image. */
	engine: DatabaseEngine;
	version: string;
	source: PlanSource;
	target: ImportEndpoint;
};

/**
 * A phase that touches the target, run with the client tools of the target's engine and major version. With a dump
 * as the source the job has no source credentials at all: the copy reads the file and the verification counts the
 * target only.
 */
export function planPhase(
	phase: "backup" | "wipe" | "import" | "verify",
	input: TargetPlanInput,
): PhasePlan {
	const server = "dump" in input.source ? null : input.source;
	const dump = "dump" in input.source ? input.source.dump : null;
	const env: Record<string, string> = {
		...(server ? endpointEnv("SRC", input.engine, server) : {}),
		...endpointEnv("DST", input.engine, input.target),
		IMPORT_CAP: String(IMPORT_VERIFY_TABLE_CAP),
		WORK_DIR: IMPORT_WORK_DIR,
		...(input.engine === "redis" ? { BERTH_MODE: phase } : {}),
	};
	return {
		image: clientImage(input.engine, input.version),
		command: scriptFor(input.engine, phase, dump),
		env,
		workVolume: phase === "backup",
		memoryMiB: MEMORY_MIB[phase],
		secrets: secretsOf(env, server ? [server, input.target] : [input.target]),
	};
}

/**
 * Proves a dump file readable before anything in the target is changed: the node has already checked its size and
 * digest, and this reads it with the tool that will restore it. Needs no credentials and touches no database.
 */
export function planDumpCheck(input: {
	engine: DatabaseEngine;
	version: string;
	format: DumpFormat;
}): PhasePlan {
	const test =
		input.format === "pg-custom"
			? `pg_restore --list "${DUMP_PATH}" > /dev/null`
			: input.format.endsWith("-gz")
				? `gzip -t "${DUMP_PATH}"`
				: `[ -s "${DUMP_PATH}" ]`;
	return {
		image: clientImage(input.engine, input.version),
		command: bash(
			[`echo "Checking the dump file."`, test, `echo "The dump file is readable."`].join("\n"),
		),
		env: {},
		workVolume: false,
		memoryMiB: MEMORY_MIB.check,
		secrets: [],
	};
}

/** Does nothing in a container, so the node removes the dump volume that the import never got to read. */
export function planDumpDiscard(input: { engine: DatabaseEngine; version: string }): PhasePlan {
	return {
		image: clientImage(input.engine, input.version),
		command: ["true"],
		env: {},
		workVolume: false,
		memoryMiB: MEMORY_MIB.discard,
		secrets: [],
	};
}
