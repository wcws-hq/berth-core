import { setTimeout as delay } from "node:timers/promises";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema";

export type Database = PostgresJsDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Tx;

export type DbHandle = {
	db: Database;
	/** Raw client, for `LISTEN`, `reserve` and health checks. */
	sql: Sql;
	close(): Promise<void>;
};

export type CreateDbOptions = {
	/** Pool size. */
	max?: number;
	/** Per-statement timeout in ms (server side). 0 disables it. */
	statementTimeoutMs?: number;
	/** A transaction that sits idle this long is rolled back by the server (a leaked or stuck transaction). 0 disables it. */
	idleInTransactionTimeoutMs?: number;
	/** Seconds an unused pooled connection is kept open. */
	idleTimeoutSec?: number;
	/** Seconds to wait for a new connection. */
	connectTimeoutSec?: number;
	/** Shown in pg_stat_activity so operators can tell the API from the CLI and backups. */
	applicationName?: string;
};

export const DEFAULT_DB_OPTIONS = {
	max: 10,
	statementTimeoutMs: 30_000,
	idleInTransactionTimeoutMs: 5 * 60_000,
	idleTimeoutSec: 30,
	connectTimeoutSec: 10,
} as const;

export function createDb(url: string, opts: CreateDbOptions = {}): DbHandle {
	const sql = postgres(url, {
		max: opts.max ?? DEFAULT_DB_OPTIONS.max,
		connect_timeout: opts.connectTimeoutSec ?? DEFAULT_DB_OPTIONS.connectTimeoutSec,
		idle_timeout: opts.idleTimeoutSec ?? DEFAULT_DB_OPTIONS.idleTimeoutSec,
		onnotice: () => {},
		connection: {
			statement_timeout: opts.statementTimeoutMs ?? DEFAULT_DB_OPTIONS.statementTimeoutMs,
			idle_in_transaction_session_timeout:
				opts.idleInTransactionTimeoutMs ?? DEFAULT_DB_OPTIONS.idleInTransactionTimeoutMs,
			...(opts.applicationName ? { application_name: opts.applicationName } : {}),
		},
	});
	return {
		db: drizzle(sql, { schema }),
		sql,
		close: () => sql.end({ timeout: 5 }),
	};
}

export async function pingDb(handle: Pick<DbHandle, "sql">): Promise<void> {
	await handle.sql`select 1`;
}

/** `host:port/database` of a connection URL, without credentials, for error messages and logs. */
export function describeDbTarget(url: string): string {
	try {
		const u = new URL(url);
		return `${u.hostname}:${u.port || "5432"}${u.pathname}`;
	} catch {
		return "the configured database";
	}
}

const TRANSIENT_NETWORK_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EPIPE",
	"CONNECT_TIMEOUT",
	"CONNECTION_CLOSED",
	"CONNECTION_ENDED",
	"CONNECTION_DESTROYED",
]);

/** Postgres is still starting up (57P03), shutting down (57P01) or out of connection slots (53300). */
const TRANSIENT_PG_CODES = new Set(["57P03", "57P01", "53300"]);

function codesOf(err: unknown): string[] {
	if (typeof err !== "object" || err === null) return [];
	const codes: string[] = [];
	if ("code" in err && typeof err.code === "string") codes.push(err.code);
	if ("errors" in err && Array.isArray(err.errors))
		for (const e of err.errors) codes.push(...codesOf(e));
	if ("cause" in err) codes.push(...codesOf(err.cause));
	return codes;
}

/** True when trying again can help: the server is not up yet or the network flapped. Bad credentials or a missing database never are. */
export function isTransientDbError(err: unknown): boolean {
	return codesOf(err).some((c) => TRANSIENT_NETWORK_CODES.has(c) || TRANSIENT_PG_CODES.has(c));
}

export class DatabaseUnavailableError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "DatabaseUnavailableError";
	}
}

export type WaitForDbOptions = {
	/** Total time to keep trying. 0 tries once. */
	timeoutMs: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
	/** Test seams. */
	sleep?: (ms: number) => Promise<void>;
	random?: () => number;
	now?: () => number;
};

function reasonOf(err: unknown): string {
	const code = codesOf(err)[0];
	const message = err instanceof Error ? err.message : String(err);
	return code && !message.includes(code) ? `${code}: ${message}` : message;
}

/**
 * Block until the database answers, retrying transient failures with exponential backoff and
 * jitter. Fails fast on errors a retry cannot fix (wrong password, unknown database) and gives up
 * with a message naming the target and the cause once `timeoutMs` has passed.
 */
export async function waitForDb(
	handle: Pick<DbHandle, "sql">,
	url: string,
	opts: WaitForDbOptions,
): Promise<void> {
	const sleep = opts.sleep ?? delay;
	const random = opts.random ?? Math.random;
	const now = opts.now ?? Date.now;
	const base = opts.baseDelayMs ?? 500;
	const cap = opts.maxDelayMs ?? 5000;
	const target = describeDbTarget(url);
	const started = now();
	for (let attempt = 1; ; attempt++) {
		try {
			await pingDb(handle);
			return;
		} catch (err) {
			const elapsed = now() - started;
			if (!isTransientDbError(err)) {
				throw new DatabaseUnavailableError(
					`PostgreSQL at ${target} rejected the connection (${reasonOf(err)}). Check the credentials and database name in DATABASE_URL.`,
					{ cause: err },
				);
			}
			if (elapsed >= opts.timeoutMs) {
				throw new DatabaseUnavailableError(
					`cannot reach PostgreSQL at ${target} after ${attempt} attempt${attempt === 1 ? "" : "s"} over ${Math.round(elapsed / 1000)}s (${reasonOf(err)}). Check that the database is running, that DATABASE_URL is correct and that the network allows the connection.`,
					{ cause: err },
				);
			}
			const ceiling = Math.min(cap, base * 2 ** (attempt - 1));
			const delay = Math.min(
				Math.round(ceiling * (0.75 + random() * 0.5)),
				Math.max(opts.timeoutMs - elapsed, 0),
			);
			opts.onRetry?.({ attempt, delayMs: delay, error: err });
			await sleep(delay);
		}
	}
}
