import {
	AppError,
	DATABASE_ENGINES,
	type DatabaseEngine,
	type ServiceSpecInput,
	ServiceSpecSchema,
} from "@wcws/shared";

export type DatabaseEngineInfo = {
	label: string;
	port: number;
	/** Selectable versions. `image` is pinned to a patch release. */
	versions: ReadonlyArray<{ version: string; image: string }>;
	defaultVersion: string;
	/** uid/gid the official (Debian based) image runs as; the data directory is owned by it. */
	uid: number;
	gid: number;
	/** Directory the data volume is mounted at. */
	dataPath: (version: string) => string;
};

const DEBIAN_999 = { uid: 999, gid: 999 };

export const databaseCatalog: Record<DatabaseEngine, DatabaseEngineInfo> = {
	postgres: {
		label: "PostgreSQL",
		port: 5432,
		versions: [
			{ version: "18", image: "postgres:18.7" },
			{ version: "17", image: "postgres:17.12" },
			{ version: "16", image: "postgres:16.16" },
			{ version: "15", image: "postgres:15.20" },
		],
		defaultVersion: "17",
		...DEBIAN_999,
		// PostgreSQL 18 images keep PGDATA in a version directory below /var/lib/postgresql.
		dataPath: (version) =>
			Number(version) >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data",
	},
	mysql: {
		label: "MySQL",
		port: 3306,
		versions: [
			{ version: "8.4", image: "mysql:8.4.13" },
			{ version: "8.0", image: "mysql:8.0.46" },
		],
		defaultVersion: "8.4",
		...DEBIAN_999,
		dataPath: () => "/var/lib/mysql",
	},
	mariadb: {
		label: "MariaDB",
		port: 3306,
		versions: [
			{ version: "11.8", image: "mariadb:11.8.9" },
			{ version: "11.4", image: "mariadb:11.4.13" },
			{ version: "10.11", image: "mariadb:10.11.19" },
		],
		defaultVersion: "11.8",
		...DEBIAN_999,
		dataPath: () => "/var/lib/mysql",
	},
	mongo: {
		label: "MongoDB",
		port: 27017,
		versions: [
			{ version: "8.0", image: "mongo:8.0.38" },
			{ version: "7.0", image: "mongo:7.0.48" },
			{ version: "6.0", image: "mongo:6.0.28" },
		],
		defaultVersion: "8.0",
		...DEBIAN_999,
		dataPath: () => "/data/db",
	},
	redis: {
		label: "Redis",
		port: 6379,
		versions: [
			{ version: "8.2", image: "redis:8.2.11" },
			{ version: "7.4", image: "redis:7.4.12" },
			{ version: "7.2", image: "redis:7.2.17" },
		],
		defaultVersion: "8.2",
		...DEBIAN_999,
		dataPath: () => "/data",
	},
};

/**
 * Images a database import runs its client tools in (pg_dump and psql, mysqldump and mysql, mongodump and mongorestore,
 * the Redis copy script). One per engine version Berth can create, matching the target's major version, so the tools
 * are never older than the server they write to. Pinned by tag and multi-arch index digest: a moved tag cannot change
 * what runs on a node. Bump tag and digest together, in step with the engine images above. Redis has no tool that
 * can load into a live server, so its import is a small Node script (`node:24-alpine`) speaking the Redis protocol.
 */
const NODE_SCRIPT_IMAGE =
	"node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";

const databaseClientImages: Record<
	DatabaseEngine,
	ReadonlyArray<{ version: string; image: string }>
> = {
	postgres: [
		{
			version: "18",
			image:
				"postgres:18.7@sha256:2ea8630df176ad090ec92136dee850397c5af8781e4bcf2e4162593691c61bbc",
		},
		{
			version: "17",
			image:
				"postgres:17.12@sha256:0d938e975177bef9f1f61f3f9dbcf2e0aa0a139568f66d3415ed8892eb97f6ac",
		},
		{
			version: "16",
			image:
				"postgres:16.16@sha256:dd2bf3ce2dc83a81674cf7f217fcfd8a5009a4b325dda5b843bfee82a06cff6f",
		},
		{
			version: "15",
			image:
				"postgres:15.20@sha256:2663a9f0fde52de94f5dad3603a1942359f49472f1017c1a6d64f66bfedacb40",
		},
	],
	mysql: [
		{
			version: "8.4",
			image: "mysql:8.4.13@sha256:a81d043930e51745522bd5c430961cf8286f0a23f0a9a2a6e0108f7ea71b0902",
		},
		{
			version: "8.0",
			image: "mysql:8.0.46@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b",
		},
	],
	mariadb: [
		{
			version: "11.8",
			image:
				"mariadb:11.8.9@sha256:d36f18d65a0459510b8b0f643b226a6d299e3206486e2b64ff20754a6d291707",
		},
		{
			version: "11.4",
			image:
				"mariadb:11.4.13@sha256:5e73baf8179b29f115101bb102763a47a017361f3e9792daccba6646c3ab1532",
		},
		{
			version: "10.11",
			image:
				"mariadb:10.11.19@sha256:7d829180b5b2a9ba74f6242876ab401a0d7dd338a807e522ef92bc9698760f20",
		},
	],
	mongo: [
		{
			version: "8.0",
			image: "mongo:8.0.38@sha256:999744ea9784b56ca8a48cb47d697b78290c817feaf7ffb6946f44171b2d4055",
		},
		{
			version: "7.0",
			image: "mongo:7.0.48@sha256:05c0067f36a36f4872808cad69c4ce0970051d292198e9c07c4263073fe4fb58",
		},
		{
			version: "6.0",
			image: "mongo:6.0.28@sha256:8b6d8f5bbedb25cb73517b65cf99f13aeb75ad5b157a56c479287a840bbad3ac",
		},
	],
	redis: [
		{ version: "8.2", image: NODE_SCRIPT_IMAGE },
		{ version: "7.4", image: NODE_SCRIPT_IMAGE },
		{ version: "7.2", image: NODE_SCRIPT_IMAGE },
	],
};

/** The client image for importing into a database of `engine` at `version`, or null when Berth has none for that version. */
export function databaseClientImage(engine: DatabaseEngine, version: string): string | null {
	return databaseClientImages[engine].find((c) => c.version === version)?.image ?? null;
}

/**
 * The client image for reading a source of `engine`, whose version is not known yet: the newest tools, which talk to
 * older servers.
 */
export function databaseProbeImage(engine: DatabaseEngine): string {
	const newest = databaseClientImages[engine][0];
	if (!newest) throw new AppError("INTERNAL", `No client image for ${engine}.`);
	return newest.image;
}

/** Image that works out what kind of server answers on a port (`detect`): a Node script, no database tools. */
export const DETECT_IMAGE = NODE_SCRIPT_IMAGE;

export type BuildDatabaseSpecInput = {
	engine: DatabaseEngine;
	version: string;
	nodeId: string;
	databaseName: string;
	username: string;
	volumeGiB: number;
	memoryMiB: number;
	/** Prefix of the secret names the caller must create. Defaults to `db-<engine>-<databaseName>`. */
	secretPrefix?: string;
};

export type BuiltDatabaseSpec = {
	spec: ServiceSpecInput;
	/** Secrets the spec references. The caller creates them (see `secretEnv` for the variable each feeds). */
	secretNames: string[];
};

type Plan = {
	env: Record<string, string>;
	secrets: Array<{ envName: string; suffix: string }>;
	args?: string[];
	command?: string[];
	health: string[];
};

function planFor(input: BuildDatabaseSpecInput): Plan {
	const { engine, databaseName, username } = input;
	const shell = (script: string) => ["sh", "-c", script];
	switch (engine) {
		case "postgres":
			return {
				env: { POSTGRES_DB: databaseName, POSTGRES_USER: username },
				secrets: [{ envName: "POSTGRES_PASSWORD", suffix: "password" }],
				// TCP, not the socket: the init-time server only listens on the socket.
				health: shell('pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'),
			};
		case "mysql":
			return {
				env: { MYSQL_DATABASE: databaseName, MYSQL_USER: username },
				secrets: [
					{ envName: "MYSQL_ROOT_PASSWORD", suffix: "root-password" },
					{ envName: "MYSQL_PASSWORD", suffix: "password" },
				],
				health: shell(
					'mysqladmin ping -h 127.0.0.1 -u root --password="$MYSQL_ROOT_PASSWORD" --silent',
				),
			};
		case "mariadb":
			return {
				env: { MARIADB_DATABASE: databaseName, MARIADB_USER: username },
				secrets: [
					{ envName: "MARIADB_ROOT_PASSWORD", suffix: "root-password" },
					{ envName: "MARIADB_PASSWORD", suffix: "password" },
				],
				health: ["healthcheck.sh", "--connect", "--innodb_initialized"],
			};
		case "mongo":
			return {
				env: { MONGO_INITDB_DATABASE: databaseName, MONGO_INITDB_ROOT_USERNAME: username },
				secrets: [{ envName: "MONGO_INITDB_ROOT_PASSWORD", suffix: "password" }],
				health: ["mongosh", "--quiet", "--eval", "db.adminCommand('ping').ok"],
			};
		case "redis":
			return {
				env: {},
				secrets: [{ envName: "REDIS_PASSWORD", suffix: "password" }],
				// The password is read from the environment at start, never placed in the spec.
				command: shell('exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes'),
				health: shell('REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli ping | grep -q PONG'),
			};
	}
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Builds the service spec for a managed database. Throws `AppError(BAD_REQUEST)` for invalid input. */
export function buildDatabaseSpec(input: BuildDatabaseSpecInput): BuiltDatabaseSpec {
	if (!DATABASE_ENGINES.includes(input.engine)) {
		throw new AppError("BAD_REQUEST", `Unknown database engine "${String(input.engine)}".`);
	}
	const info = databaseCatalog[input.engine];
	const entry = info.versions.find((v) => v.version === input.version);
	if (!entry) {
		const known = info.versions.map((v) => v.version).join(", ");
		throw new AppError(
			"BAD_REQUEST",
			`${info.label} version "${input.version}" is not available (choose one of ${known}).`,
		);
	}
	if (
		(input.engine === "mysql" || input.engine === "mariadb") &&
		input.username.toLowerCase() === "root"
	) {
		throw new AppError(
			"BAD_REQUEST",
			"username cannot be root; the root account is created separately.",
		);
	}
	for (const [field, value] of [
		["databaseName", input.databaseName],
		["username", input.username],
	] as const) {
		if (!NAME_RE.test(value)) {
			throw new AppError(
				"BAD_REQUEST",
				`${field} must start with a letter or underscore and contain only letters, digits and underscores (max 63).`,
			);
		}
	}
	if (!Number.isInteger(input.volumeGiB) || input.volumeGiB < 1 || input.volumeGiB > 10_000) {
		throw new AppError("BAD_REQUEST", "volumeGiB must be a whole number between 1 and 10000.");
	}
	if (!Number.isInteger(input.memoryMiB) || input.memoryMiB < 32 || input.memoryMiB > 262_144) {
		throw new AppError("BAD_REQUEST", "memoryMiB must be a whole number between 32 and 262144.");
	}

	const plan = planFor(input);
	const prefix = input.secretPrefix ?? `db-${input.engine}-${input.databaseName}`;
	const secretEnv = plan.secrets.map((s) => ({
		name: s.envName,
		secretName: `${prefix}-${s.suffix}`,
	}));

	const spec: ServiceSpecInput = {
		source: { type: "image", image: entry.image },
		nodeId: input.nodeId,
		replicas: 1,
		...(plan.command ? { command: plan.command } : {}),
		env: plan.env,
		secretEnv,
		ports: [{ container: info.port, protocol: "tcp" }],
		resources: { cpuMillis: 500, memoryMiB: input.memoryMiB },
		volumes: [{ name: "data", mountPath: info.dataPath(input.version), sizeGiB: input.volumeGiB }],
		domains: [],
		health: {
			type: "cmd",
			command: plan.health,
			intervalSec: 10,
			timeoutSec: 5,
			retries: 6,
			startPeriodSec: 30,
		},
		// Two instances must never share a data directory, so no rolling or blue/green overlap.
		strategy: { type: "recreate" },
		security: { runAsUser: info.uid, runAsGroup: info.gid },
		exposure: "internal",
		database: {
			engine: input.engine,
			version: input.version,
			databaseName: input.databaseName,
			username: input.username,
		},
	};

	// Fail here, with the schema's message, rather than later in the deploy engine.
	const parsed = ServiceSpecSchema.safeParse(spec);
	if (!parsed.success) {
		const issues = parsed.error.issues;
		throw new AppError(
			"BAD_REQUEST",
			`Invalid database settings: ${issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
		);
	}
	return { spec: parsed.data, secretNames: secretEnv.map((s) => s.secretName) };
}
