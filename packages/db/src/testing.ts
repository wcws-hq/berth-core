import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { createDb, type DbHandle } from "./client";
import { resolveDatabaseUrl, resolveDataDir } from "./env";
import { migrate } from "./migrate";

/** Admin URL of the dev Postgres (from DATABASE_URL or data/.env), or null when unavailable. */
export function adminDatabaseUrl(): string | null {
	return resolveDatabaseUrl(process.env, resolveDataDir(process.env)) ?? null;
}

export async function postgresAvailable(): Promise<boolean> {
	const url = adminDatabaseUrl();
	if (!url) return false;
	const sql = postgres(url, { max: 1, connect_timeout: 3, onnotice: () => {} });
	try {
		await sql`select 1`;
		return true;
	} catch {
		return false;
	} finally {
		await sql.end({ timeout: 1 });
	}
}

export type TestDb = DbHandle & { url: string; drop(): Promise<void> };

/** Creates a throwaway database, migrates it, and returns a handle whose `drop()` removes it. */
export async function createTestDb(): Promise<TestDb> {
	const adminUrl = adminDatabaseUrl();
	if (!adminUrl) throw new Error("no DATABASE_URL and no data/.env; run scripts/db-up.sh");
	const name = `wcws_test_${randomBytes(6).toString("hex")}`;
	const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
	await admin.unsafe(`create database ${name}`);
	await admin.end({ timeout: 2 });
	const url = new URL(adminUrl);
	url.pathname = `/${name}`;
	const handle = createDb(url.toString(), { max: 4 });
	await migrate(url.toString());
	return {
		...handle,
		url: url.toString(),
		async drop() {
			await handle.close();
			const a = postgres(adminUrl, { max: 1, onnotice: () => {} });
			await a.unsafe(`drop database if exists ${name} with (force)`);
			await a.end({ timeout: 2 });
		},
	};
}

/** drizzle wraps driver errors ("Failed query"); the Postgres message lives on `cause`. */
export async function pgError(promise: PromiseLike<unknown>): Promise<string> {
	try {
		await promise;
	} catch (e) {
		const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : "";
		return `${e instanceof Error ? e.message : String(e)} ${cause}`;
	}
	return "no error";
}
