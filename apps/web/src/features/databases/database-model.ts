import { databaseMemoryMiB, SLUG_RE } from "@wcws/shared";

export type EngineId = "postgres" | "mysql" | "mariadb" | "mongo" | "redis";
export type DatabaseStatus = "not_deployed" | "deploying" | "running" | "failed" | "stopped";

export const ENGINE_LABEL: Record<EngineId, string> = {
	postgres: "PostgreSQL",
	mysql: "MySQL",
	mariadb: "MariaDB",
	mongo: "MongoDB",
	redis: "Redis",
};

/** The command line client each engine's container carries; the database terminal starts it. */
export const CLIENT_LABEL: Record<EngineId, string> = {
	postgres: "psql",
	mysql: "mysql",
	mariadb: "mariadb",
	mongo: "mongosh",
	redis: "redis-cli",
};

export const STATUS_LABEL: Record<DatabaseStatus, string> = {
	not_deployed: "Not deployed",
	deploying: "Deploying",
	running: "Running",
	failed: "Failed",
	stopped: "Stopped",
};

export const STATUS_TONE: Record<
	DatabaseStatus,
	"muted" | "accent" | "success" | "danger" | "warn"
> = {
	not_deployed: "muted",
	deploying: "accent",
	running: "success",
	failed: "danger",
	stopped: "warn",
};

export const SIZES = {
	small: { label: "Small", volumeGiB: 5, memoryMiB: 512 },
	medium: { label: "Medium", volumeGiB: 20, memoryMiB: 1024 },
	large: { label: "Large", volumeGiB: 100, memoryMiB: 4096 },
} as const;
export type SizeId = keyof typeof SIZES;

/** The memory a database of this engine gets at this size; MySQL and MongoDB are raised above the Small preset. */
export const sizeMemoryMiB = (engine: EngineId, size: SizeId): number =>
	databaseMemoryMiB(engine, SIZES[size].memoryMiB);

/** What each size means in plain words, for people who do not know what a gigabyte of memory buys. */
export const SIZE_BLURB: Record<SizeId, string> = {
	small: "Good for trying things out and small apps.",
	medium: "A busy app or a small shop.",
	large: "Lots of visitors or lots of data.",
};

/** One plain sentence per engine, for the engine cards. */
export const ENGINE_BLURB: Record<EngineId, string> = {
	postgres: "The all-round favourite for apps and websites.",
	mysql: "Widely used, and a good fit for WordPress and classic web apps.",
	mariadb: "A community version of MySQL that works the same way.",
	mongo: "Keeps flexible documents instead of tables.",
	redis: "A very fast memory store for caches and queues.",
};

/** Memory in the unit people think in: "512 MiB", "4 GiB". */
export function formatMemory(mib: number): string {
	return mib >= 1024 && mib % 1024 === 0 ? `${mib / 1024} GiB` : `${mib} MiB`;
}

export const formatVolume = (gib: number | null): string => (gib === null ? "none" : `${gib} GiB`);

/** Engines the control plane can back up (everything but Redis, which has its own persistence). */
export const supportsBackups = (engine: EngineId): boolean => engine !== "redis";

/* ---------------------------------------------------------- connection string */

const MASK = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";

/**
 * Hides the password in a `scheme://user:password@host/...` string. Idempotent, and a string
 * without credentials is returned unchanged, so it is safe to run over anything the API returns
 * before it reaches the screen.
 */
export function maskConnectionString(value: string): string {
	const m = value.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)(.*)$/s);
	if (!m) return value;
	const [, scheme = "", authority = "", rest = ""] = m;
	const at = authority.lastIndexOf("@");
	if (at === -1) return value;
	const userinfo = authority.slice(0, at);
	const host = authority.slice(at + 1);
	const colon = userinfo.indexOf(":");
	if (colon === -1) return value;
	return `${scheme}${userinfo.slice(0, colon)}:${MASK}@${host}${rest}`;
}

/* ------------------------------------------------------------------- create */

export interface CreateDatabaseValues {
	engine: EngineId;
	version: string;
	name: string;
	size: SizeId;
	environmentId: string;
	nodeId: string;
	advanced: boolean;
	databaseName: string;
	username: string;
	volumeGiB: string;
	memoryMiB: string;
}

export type CreateDatabaseErrors = Partial<
	Record<keyof CreateDatabaseValues | "projectId", string>
>;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export function validateCreateDatabase(values: CreateDatabaseValues): CreateDatabaseErrors {
	const errors: CreateDatabaseErrors = {};
	if (!SLUG_RE.test(values.name)) {
		errors.name =
			"Lowercase letters, digits and dashes, up to 48 characters. Other services reach it by this name.";
	}
	if (values.version === "") errors.version = "Pick a version.";
	if (values.environmentId === "") errors.environmentId = "Pick an environment.";
	if (values.nodeId === "") errors.nodeId = "Pick a server or cluster.";
	if (values.advanced) {
		if (values.databaseName !== "" && !IDENTIFIER.test(values.databaseName)) {
			errors.databaseName = "Letters, digits and underscores, not starting with a digit.";
		}
		if (values.username !== "" && !IDENTIFIER.test(values.username)) {
			errors.username = "Letters, digits and underscores, not starting with a digit.";
		}
		const gib = values.volumeGiB.trim();
		if (gib !== "" && !(/^\d+$/.test(gib) && Number(gib) >= 1 && Number(gib) <= 10_000)) {
			errors.volumeGiB = "Whole GiB between 1 and 10000.";
		}
		const mib = values.memoryMiB.trim();
		if (mib !== "" && !(/^\d+$/.test(mib) && Number(mib) >= 32 && Number(mib) <= 262_144)) {
			errors.memoryMiB = "Whole MiB between 32 and 262144.";
		}
	}
	return errors;
}

export interface CreateDatabaseBody {
	environmentId: string;
	nodeId: string;
	engine: EngineId;
	version: string;
	name: string;
	size: SizeId;
	databaseName?: string;
	username?: string;
	volumeGiB?: number;
	memoryMiB?: number;
}

/** Overrides are sent only from the advanced section, and only when filled in. */
export function toCreateBody(values: CreateDatabaseValues): CreateDatabaseBody {
	const body: CreateDatabaseBody = {
		environmentId: values.environmentId,
		nodeId: values.nodeId,
		engine: values.engine,
		version: values.version,
		name: values.name,
		size: values.size,
	};
	if (!values.advanced) return body;
	if (values.databaseName !== "") body.databaseName = values.databaseName;
	if (values.username !== "") body.username = values.username;
	if (values.volumeGiB.trim() !== "") body.volumeGiB = Number(values.volumeGiB);
	if (values.memoryMiB.trim() !== "") body.memoryMiB = Number(values.memoryMiB);
	return body;
}

/** A readable default service name from the engine, for example `postgres-main`. */
export const suggestName = (engine: EngineId): string => `${engine}-main`;

/* ------------------------------------------------------------------- delete */

export interface DeleteChoice {
	purgeVolumes: boolean;
	force: boolean;
}

export function toDeleteBody(id: string, name: string, choice: DeleteChoice) {
	return {
		id,
		purgeVolumes: choice.purgeVolumes,
		force: choice.force,
		// The API only reads `confirm` when the volumes are purged; the dialog has already matched it.
		...(choice.purgeVolumes ? { confirm: name } : {}),
	};
}

/* ------------------------------------------------------------ external access */

const MIN_EXTERNAL_PORT = 1024;
const MAX_EXTERNAL_PORT = 65_535;

/** Why a typed external port cannot be used, or null. The API checks again, with the policy and the other services. */
export function externalPortError(value: string): string | null {
	const text = value.trim();
	if (!/^\d+$/.test(text)) return "Enter a whole number.";
	const port = Number(text);
	if (port < MIN_EXTERNAL_PORT || port > MAX_EXTERNAL_PORT) {
		return `Use a port from ${MIN_EXTERNAL_PORT} to ${MAX_EXTERNAL_PORT}.`;
	}
	return null;
}

/* ---------------------------------------------------------- password change */

export type RedeployState =
	| { state: "not_needed" }
	| { state: "queued"; deploymentId: string }
	| { state: "failed"; error: string };

/** What happens to the database container after a password change, in words. */
export function redeployNote(redeploy: RedeployState): string {
	switch (redeploy.state) {
		case "not_needed":
			return "The database keeps running; it does not need a restart for this.";
		case "queued":
			return "The database is restarting so that its environment matches the new password. It is unavailable for a short moment.";
		case "failed":
			return `The restart could not be queued: ${redeploy.error} Deploy the database again so it picks up the new password.`;
	}
}
