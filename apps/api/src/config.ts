import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readDotEnv, resolveDatabaseUrl, resolveDataDir } from "@wcws/db";
import { z } from "zod";
import { parseManifestUrlTemplate } from "./modules/updates/url";

const bool = z.enum(["true", "false", "1", "0"]).transform((v) => v === "true" || v === "1");
const int = (min: number, max: number, fallback: number) =>
	z.coerce.number().int().min(min).max(max).default(fallback);

const EnvSchema = z.object({
	NODE_ENV: z.string().optional(),
	WCWS_DATA_DIR: z.string().min(1).optional(),
	DATABASE_URL: z
		.string()
		.regex(/^postgres(ql)?:\/\//, "must be a postgres:// URL")
		.optional(),
	WCWS_BASE_URL: z.url().default("http://127.0.0.1:4100"),
	WCWS_GATEWAY_URL: z.url().default("https://127.0.0.1:4443"),
	/** Base64 32-byte master key. When unset the keyring file under data/keys is used. */
	WCWS_SECRET_KEY: z
		.string()
		.refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64")
		.optional(),
	WCWS_LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
	WCWS_BIND: z.string().min(1).default("127.0.0.1"),
	WCWS_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
	/** Extra browser origins allowed to call the API (comma separated), e.g. a Vite dev server. */
	WCWS_TRUSTED_ORIGINS: z.string().default(""),
	/** Trust X-Forwarded-For for client IPs. Only enable behind a reverse proxy you control. */
	WCWS_TRUST_PROXY: bool.default(false),
	/** Allow listening on a non-loopback address while WCWS_BASE_URL is plain http (session cookies then travel in clear). */
	WCWS_ALLOW_INSECURE_HTTP: bool.default(false),
	/**
	 * Set by the installer (never guessed) when this server also runs apps behind the control plane's own proxy. The
	 * control plane's host name is then reserved: no service may use it as a domain.
	 */
	WCWS_SINGLE_SERVER: bool.default(false),
	/** Built web app to serve. Defaults to apps/web/dist next to this package. */
	WCWS_WEB_DIST: z.string().min(1).optional(),
	/** Override for bundled builds where packages/db/drizzle is not next to the code. */
	WCWS_MIGRATIONS_DIR: z.string().min(1).optional(),

	/** Database pool size. Keep well under the server's max_connections (Postgres default 100). */
	WCWS_DB_POOL_MAX: int(1, 200, 10),
	/** Server-side per-statement timeout. 0 disables it. */
	WCWS_DB_STATEMENT_TIMEOUT_MS: int(0, 3_600_000, 30_000),
	/** Seconds an unused pooled connection stays open. */
	WCWS_DB_IDLE_TIMEOUT_SEC: int(1, 3600, 30),
	/** Seconds to wait for one new connection. */
	WCWS_DB_CONNECT_TIMEOUT_SEC: int(1, 120, 10),
	/** Seconds to keep retrying an unreachable database at startup (Postgres may still be booting). 0 tries once. */
	WCWS_DB_STARTUP_WAIT_SEC: int(0, 3600, 60),

	/** After SIGTERM: seconds to drain and stop everything before the process exits anyway. Keep below the orchestrator's kill timeout. */
	WCWS_SHUTDOWN_TIMEOUT_SEC: int(1, 300, 25),

	/** Concurrent server-sent-event streams (live logs, progress) one user may hold open. */
	WCWS_MAX_STREAMS_PER_USER: int(1, 1000, 40),
	/** Same, summed over an organization. */
	WCWS_MAX_STREAMS_PER_ORG: int(1, 10_000, 200),

	/** Deployment log lines are deleted this many days after they were written. 0 keeps them forever. */
	WCWS_RETENTION_DEPLOYMENT_LOG_DAYS: int(0, 3650, 30),
	/** Webhook delivery ids (the idempotency record) are forgotten after this many days. 0 keeps them forever. */
	WCWS_RETENTION_WEBHOOK_DELIVERY_DAYS: int(0, 3650, 14),

	/** Where signed releases are published (the https URL of release.json, `{channel}` allowed). Empty: set it in Settings > Updates. */
	WCWS_UPDATE_MANIFEST_URL: z.string().default(""),
	WCWS_UPDATE_CHANNEL: z.enum(["stable", "beta", ""]).default(""),
	/** Pinned release public key(s); the image sets it. Defaults to deploy/release-public-key.pem of the repository. */
	WCWS_RELEASE_KEY_FILE: z.string().min(1).optional(),
	/** Directory of extra `*.pem` release keys the operator mounted read-only. */
	WCWS_RELEASE_KEYS_DIR: z.string().min(1).optional(),
});

export type Config = {
	dataDir: string;
	databaseUrl: string;
	baseUrl: string;
	gatewayUrl: string;
	secretKey: string | undefined;
	logLevel: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
	bind: string;
	port: number;
	/** Origins allowed for browser requests: the base URL origin plus WCWS_TRUSTED_ORIGINS. */
	trustedOrigins: string[];
	trustProxy: boolean;
	/** Host names no service domain or redirect may claim. Only the control plane's own host name, and only in single-server mode. */
	reservedHosts: string[];
	/** True when this server also runs apps behind the control plane's own proxy (`WCWS_SINGLE_SERVER`). That proxy has no DNS challenges and no wildcard certificates. */
	singleServer: boolean;
	migrationsDir: string | undefined;
	/** True when the public URL is https; cookies are then `Secure`. */
	secureCookies: boolean;
	/** NODE_ENV=production: development conveniences are off and unsafe combinations are refused. */
	production: boolean;
	db: {
		poolMax: number;
		statementTimeoutMs: number;
		idleTimeoutSec: number;
		connectTimeoutSec: number;
		startupWaitMs: number;
	};
	shutdownTimeoutMs: number;
	limits: { streamsPerUser: number; streamsPerOrg: number };
	retention: { deploymentLogDays: number; webhookDeliveryDays: number };
	/** Software updates (docs/RELEASING.md): the environment's defaults and where the pinned keys and the host handshake live. */
	updates: {
		manifestUrl: string | null;
		/** null: not fixed by the environment, Settings > Updates chooses (stable when nothing is set). */
		channel: "stable" | "beta" | null;
		keyFile: string;
		keysDir: string | null;
		/** `<data>/updates`: `request.json` and `status.json` shared with the host updater, and downloaded agent packages. */
		dir: string;
	};
	paths: {
		keys: string;
		logs: string;
		uploads: string;
		/** Database dump files uploaded for an import, until the import ran or they expired. */
		dumps: string;
		setupToken: string;
		webDist: string;
	};
};

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

function isLoopbackHost(bind: string): boolean {
	const host = bind
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** A key of one repeated byte (all zeros, "AAAA…") is a placeholder, not a secret. */
function isTrivialKey(base64: string): boolean {
	const bytes = Buffer.from(base64, "base64");
	return bytes.every((b) => b === bytes[0]);
}

/**
 * Validate the environment. Outside production, `data/.env` (written by scripts/db-up.sh) fills in
 * anything not set in the real environment, so a bare `pnpm dev` works against the dev database.
 * In production the process environment is the only source: a stray file in the data directory
 * must not be able to change how a deployed instance is configured.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
	const production = env.NODE_ENV === "production";
	const dataDir = resolveDataDir(env);
	const fromFile = production ? {} : readDotEnv(join(dataDir, ".env"));
	const merged = { ...fromFile, ...stripUndefined(env) };
	const databaseUrl = production ? env.DATABASE_URL : resolveDatabaseUrl(env, dataDir);
	const parsed = EnvSchema.safeParse({ ...merged, DATABASE_URL: databaseUrl });
	if (!parsed.success) {
		const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
		throw new ConfigError(`invalid configuration: ${issues}`);
	}
	const e = parsed.data;
	if (!e.DATABASE_URL) {
		throw new ConfigError(
			production
				? "DATABASE_URL is not set"
				: "DATABASE_URL is not set and data/.env has none; run scripts/db-up.sh or set DATABASE_URL",
		);
	}
	const base = new URL(e.WCWS_BASE_URL);
	if (base.protocol === "http:" && !isLoopbackHost(e.WCWS_BIND) && !e.WCWS_ALLOW_INSECURE_HTTP) {
		throw new ConfigError(
			`WCWS_BIND=${e.WCWS_BIND} is reachable from the network but WCWS_BASE_URL is http: session cookies would travel in clear text. Put the API behind https and set WCWS_BASE_URL to the https URL, bind to 127.0.0.1, or set WCWS_ALLOW_INSECURE_HTTP=true to accept the risk.`,
		);
	}
	const extra = e.WCWS_TRUSTED_ORIGINS.split(",")
		.map((o) => o.trim())
		.filter(Boolean)
		.map((o) => new URL(o).origin);
	if (production) assertProductionSafe(e, base, extra);
	if (e.WCWS_UPDATE_MANIFEST_URL.trim() !== "") {
		try {
			parseManifestUrlTemplate(e.WCWS_UPDATE_MANIFEST_URL);
		} catch (err) {
			throw new ConfigError(
				`invalid configuration: WCWS_UPDATE_MANIFEST_URL: ${err instanceof Error ? err.message : "not acceptable"}`,
			);
		}
	}
	return {
		dataDir,
		databaseUrl: e.DATABASE_URL,
		baseUrl: base.origin,
		gatewayUrl: e.WCWS_GATEWAY_URL,
		secretKey: e.WCWS_SECRET_KEY,
		logLevel: e.WCWS_LOG_LEVEL,
		bind: e.WCWS_BIND,
		port: e.WCWS_PORT,
		trustedOrigins: [...new Set([base.origin, ...extra])],
		trustProxy: e.WCWS_TRUST_PROXY,
		reservedHosts: e.WCWS_SINGLE_SERVER ? [base.hostname] : [],
		singleServer: e.WCWS_SINGLE_SERVER,
		migrationsDir: e.WCWS_MIGRATIONS_DIR,
		secureCookies: base.protocol === "https:",
		production,
		db: {
			poolMax: e.WCWS_DB_POOL_MAX,
			statementTimeoutMs: e.WCWS_DB_STATEMENT_TIMEOUT_MS,
			idleTimeoutSec: e.WCWS_DB_IDLE_TIMEOUT_SEC,
			connectTimeoutSec: e.WCWS_DB_CONNECT_TIMEOUT_SEC,
			startupWaitMs: e.WCWS_DB_STARTUP_WAIT_SEC * 1000,
		},
		shutdownTimeoutMs: e.WCWS_SHUTDOWN_TIMEOUT_SEC * 1000,
		limits: {
			streamsPerUser: e.WCWS_MAX_STREAMS_PER_USER,
			streamsPerOrg: e.WCWS_MAX_STREAMS_PER_ORG,
		},
		retention: {
			deploymentLogDays: e.WCWS_RETENTION_DEPLOYMENT_LOG_DAYS,
			webhookDeliveryDays: e.WCWS_RETENTION_WEBHOOK_DELIVERY_DAYS,
		},
		updates: {
			manifestUrl:
				e.WCWS_UPDATE_MANIFEST_URL.trim() === "" ? null : e.WCWS_UPDATE_MANIFEST_URL.trim(),
			channel: e.WCWS_UPDATE_CHANNEL === "" ? null : e.WCWS_UPDATE_CHANNEL,
			keyFile:
				e.WCWS_RELEASE_KEY_FILE ??
				fileURLToPath(new URL("../../../deploy/release-public-key.pem", import.meta.url)),
			keysDir: e.WCWS_RELEASE_KEYS_DIR ?? null,
			dir: join(dataDir, "updates"),
		},
		paths: {
			keys: join(dataDir, "keys"),
			logs: join(dataDir, "logs"),
			uploads: join(dataDir, "uploads"),
			dumps: join(dataDir, "dumps"),
			setupToken: join(dataDir, ".setup-token"),
			webDist: e.WCWS_WEB_DIST ?? fileURLToPath(new URL("../../web/dist", import.meta.url)),
		},
	};
}

/** Combinations that are fine on a laptop and wrong on a server. Only checked when NODE_ENV=production. */
function assertProductionSafe(
	e: z.infer<typeof EnvSchema>,
	base: URL,
	trustedOrigins: string[],
): void {
	const problems: string[] = [];
	if (base.protocol === "http:" && !isLoopbackHost(base.hostname) && !e.WCWS_ALLOW_INSECURE_HTTP) {
		problems.push(
			`WCWS_BASE_URL=${base.origin} is plain http on a non-loopback host, so session cookies would not be Secure; use an https URL (or set WCWS_ALLOW_INSECURE_HTTP=true to accept the risk)`,
		);
	}
	if (new URL(e.WCWS_GATEWAY_URL).protocol !== "https:") {
		problems.push("WCWS_GATEWAY_URL must be https: the agent gateway only speaks mutual TLS");
	}
	for (const origin of trustedOrigins) {
		const url = new URL(origin);
		if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
			problems.push(
				`WCWS_TRUSTED_ORIGINS contains ${origin}: a plain-http origin other than loopback may not call the API in production`,
			);
		}
	}
	if (e.WCWS_SECRET_KEY && isTrivialKey(e.WCWS_SECRET_KEY)) {
		problems.push(
			"WCWS_SECRET_KEY is a single repeated byte; generate a real one with `openssl rand -base64 32`",
		);
	}
	if (problems.length > 0) {
		throw new ConfigError(`unsafe production configuration: ${problems.join("; ")}`);
	}
}

/** Settings that start fine but that an operator should reconsider. Logged once at startup. */
export function configWarnings(config: Config): string[] {
	const out: string[] = [];
	if (config.logLevel === "debug" || config.logLevel === "trace") {
		out.push(
			`WCWS_LOG_LEVEL=${config.logLevel} writes request detail to the logs; use info outside troubleshooting`,
		);
	}
	if (config.trustProxy && !isLoopbackHost(config.bind) && !config.production) {
		out.push(
			"WCWS_TRUST_PROXY is on while listening on a network address: anyone who can reach the port directly can spoof their IP address; make sure only the reverse proxy can",
		);
	}
	if (!config.trustProxy && config.secureCookies) {
		out.push(
			"WCWS_BASE_URL is https but WCWS_TRUST_PROXY is off: behind a reverse proxy every client then appears with the proxy's address and shares one rate limit; set WCWS_TRUST_PROXY=true if a proxy you control sits in front",
		);
	}
	if (config.db.poolMax > 50) {
		out.push(
			`WCWS_DB_POOL_MAX=${config.db.poolMax} is high; Postgres allows 100 connections by default`,
		);
	}
	if (config.shutdownTimeoutMs >= 60_000) {
		out.push(
			`WCWS_SHUTDOWN_TIMEOUT_SEC=${config.shutdownTimeoutMs / 1000}: the container's stop_grace_period must be longer than this or Docker kills the process first`,
		);
	}
	return out;
}

function stripUndefined(env: Record<string, string | undefined>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
	);
}
