import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate as drizzleMigrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type ReservedSql } from "postgres";

export const DEFAULT_MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

/** Arbitrary constant: the session-level advisory lock that serialises migrations across instances. */
export const MIGRATION_LOCK_KEY = 7_361_902_845;

const LOCK_POLL_MS = 500;
const DEFAULT_LOCK_TIMEOUT_MS = 120_000;

export class SchemaTooNewError extends Error {
	constructor(appliedAt: Date, knownAt: Date) {
		super(
			`the database schema is newer than this build (latest applied migration ${appliedAt.toISOString()}, latest known to this build ${knownAt.toISOString()}). Refusing to start so an older version cannot damage data written by a newer one; run the matching or a newer release, or restore a backup taken before the upgrade.`,
		);
		this.name = "SchemaTooNewError";
	}
}

export class MigrationLockTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(
			`another instance has held the migration lock for more than ${Math.round(timeoutMs / 1000)}s; not starting. Check what the other instance is doing (select * from pg_stat_activity).`,
		);
		this.name = "MigrationLockTimeoutError";
	}
}

export type MigrateOptions = {
	migrationsFolder?: string;
	lockTimeoutMs?: number;
	onWaitForLock?: () => void;
};

async function acquireLock(
	lock: ReservedSql,
	timeoutMs: number,
	onWait?: () => void,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let waited = false;
	for (;;) {
		const [row] = await lock<
			{ ok: boolean }[]
		>`select pg_try_advisory_lock(${MIGRATION_LOCK_KEY}) as ok`;
		if (row?.ok) return;
		if (Date.now() >= deadline) throw new MigrationLockTimeoutError(timeoutMs);
		if (!waited) {
			waited = true;
			onWait?.();
		}
		await sleep(LOCK_POLL_MS);
	}
}

/**
 * Apply pending migrations. Safe when several instances start at once: a session-level advisory
 * lock serialises them, and whoever comes second finds nothing left to do. Refuses to touch a
 * database whose latest applied migration is newer than the newest one this build knows about.
 * Runs on its own connections with no statement timeout, because index builds on a large table can
 * legitimately take longer than the pool's per-statement limit.
 * `migrationsFolder` is needed when the API is bundled.
 */
export async function migrate(url: string, opts: MigrateOptions = {}): Promise<void> {
	const migrationsFolder = opts.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER;
	const known = readMigrationFiles({ migrationsFolder });
	const knownAt = known.reduce((max, m) => Math.max(max, m.folderMillis), 0);
	const sql = postgres(url, {
		max: 2,
		connect_timeout: 10,
		onnotice: () => {},
		connection: { statement_timeout: 0, application_name: "wcws-migrate" },
	});
	try {
		const lock = await sql.reserve();
		try {
			await acquireLock(lock, opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS, opts.onWaitForLock);
			const [present] = await sql<
				{ t: string | null }[]
			>`select to_regclass('drizzle.__drizzle_migrations')::text as t`;
			if (present?.t) {
				const [latest] = await sql<
					{ at: string | null }[]
				>`select max(created_at)::text as at from drizzle.__drizzle_migrations`;
				const appliedAt = Number(latest?.at ?? 0);
				if (appliedAt > knownAt)
					throw new SchemaTooNewError(new Date(appliedAt), new Date(knownAt));
			}
			await drizzleMigrate(drizzle(sql), { migrationsFolder });
		} finally {
			await lock`select pg_advisory_unlock(${MIGRATION_LOCK_KEY})`.catch(() => undefined);
			lock.release();
		}
	} finally {
		await sql.end({ timeout: 5 });
	}
}
