import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import {
	createDb,
	DatabaseUnavailableError,
	describeDbTarget,
	isTransientDbError,
	migrate,
	SchemaTooNewError,
	waitForDb,
} from "../src";
import { adminDatabaseUrl, postgresAvailable } from "../src/testing";

const available = await postgresAvailable();

/** A pg-shaped handle whose queries fail with the given errors in order, then succeed. */
function flaky(errors: unknown[]) {
	let calls = 0;
	const sql = (() => {
		const err = errors[calls++];
		return err === undefined ? Promise.resolve([]) : Promise.reject(err);
	}) as unknown as Parameters<typeof waitForDb>[0]["sql"];
	return { handle: { sql }, calls: () => calls };
}

const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
	code: "ECONNREFUSED",
});

describe("waitForDb", () => {
	it("retries transient failures with growing, jittered delays and then succeeds", async () => {
		const { handle, calls } = flaky([refused, refused, refused]);
		const delays: number[] = [];
		await waitForDb(handle, "postgres://u:secret@db:5432/wcws", {
			timeoutMs: 60_000,
			baseDelayMs: 100,
			maxDelayMs: 1000,
			random: () => 0.5,
			sleep: async (ms) => {
				delays.push(ms);
			},
			now: () => 0,
		});
		expect(calls()).toBe(4);
		expect(delays).toEqual([100, 200, 400]);
	});

	it("caps the delay", async () => {
		const { handle } = flaky(Array.from({ length: 6 }, () => refused));
		const delays: number[] = [];
		await waitForDb(handle, "postgres://u:p@db/wcws", {
			timeoutMs: 60_000,
			baseDelayMs: 100,
			maxDelayMs: 300,
			random: () => 0.5,
			sleep: async (ms) => {
				delays.push(ms);
			},
			now: () => 0,
		});
		expect(Math.max(...delays)).toBe(300);
	});

	it("gives up after the deadline with a message that names the target, not the password", async () => {
		let clock = 0;
		const { handle, calls } = flaky(Array.from({ length: 50 }, () => refused));
		const error = await waitForDb(handle, "postgres://wcws:hunter2@db.internal:5432/wcws", {
			timeoutMs: 3000,
			baseDelayMs: 1000,
			maxDelayMs: 1000,
			random: () => 0.5,
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(DatabaseUnavailableError);
		const message = (error as Error).message;
		expect(message).toContain("db.internal:5432/wcws");
		expect(message).toContain("ECONNREFUSED");
		expect(message).not.toContain("hunter2");
		expect(calls()).toBeGreaterThan(1);
		expect(calls()).toBeLessThan(10);
	});

	it("fails at once on errors a retry cannot fix", async () => {
		const badPassword = Object.assign(new Error("password authentication failed"), {
			code: "28P01",
		});
		const { handle, calls } = flaky([badPassword]);
		await expect(
			waitForDb(handle, "postgres://u:p@db/wcws", { timeoutMs: 60_000, sleep: async () => {} }),
		).rejects.toThrow(/rejected the connection.*Check the credentials/);
		expect(calls()).toBe(1);
	});

	it("really fails against a closed port", async () => {
		const handle = createDb("postgres://u:p@127.0.0.1:1/none", { connectTimeoutSec: 1 });
		try {
			await expect(
				waitForDb(handle, "postgres://u:p@127.0.0.1:1/none", { timeoutMs: 0 }),
			).rejects.toThrow(/cannot reach PostgreSQL at 127\.0\.0\.1:1\/none/);
		} finally {
			await handle.close();
		}
	});
});

describe("isTransientDbError", () => {
	it("recognises network errors, aggregate errors and startup states, and nothing else", () => {
		expect(isTransientDbError(refused)).toBe(true);
		expect(isTransientDbError(new AggregateError([refused]))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { errors: [refused] }))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "57P03" }))).toBe(true);
		expect(isTransientDbError(new Error("boom", { cause: refused }))).toBe(true);
		expect(isTransientDbError(Object.assign(new Error("x"), { code: "42P01" }))).toBe(false);
		expect(isTransientDbError("nope")).toBe(false);
	});
});

describe("describeDbTarget", () => {
	it("hides credentials and defaults the port", () => {
		expect(describeDbTarget("postgres://u:p@h/db")).toBe("h:5432/db");
		expect(describeDbTarget("not a url")).toBe("the configured database");
	});
});

describe.skipIf(!available)("migrate (real postgres)", () => {
	async function withEmptyDatabase(run: (url: string) => Promise<void>): Promise<void> {
		const adminUrl = adminDatabaseUrl();
		if (!adminUrl) throw new Error("no admin url");
		const name = `wcws_test_${randomBytes(6).toString("hex")}`;
		const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
		await admin.unsafe(`create database ${name}`);
		const url = new URL(adminUrl);
		url.pathname = `/${name}`;
		try {
			await run(url.toString());
		} finally {
			await admin.unsafe(`drop database if exists ${name} with (force)`);
			await admin.end({ timeout: 2 });
		}
	}

	it("lets several instances start at once: one applies, the others wait, nothing runs twice", async () => {
		await withEmptyDatabase(async (url) => {
			const waits: number[] = [];
			await Promise.all(
				Array.from({ length: 4 }, () => migrate(url, { onWaitForLock: () => waits.push(1) })),
			);
			const sql = postgres(url, { max: 1, onnotice: () => {} });
			try {
				const [applied] = await sql<
					{ n: string }[]
				>`select count(*)::text as n from drizzle.__drizzle_migrations`;
				const [tables] = await sql<
					{ n: string }[]
				>`select count(*)::text as n from information_schema.tables where table_name = 'deployment'`;
				expect(Number(applied?.n)).toBeGreaterThan(0);
				expect(tables?.n).toBe("1");
				// Running it again changes nothing.
				await migrate(url);
				const [again] = await sql<
					{ n: string }[]
				>`select count(*)::text as n from drizzle.__drizzle_migrations`;
				expect(again?.n).toBe(applied?.n);
			} finally {
				await sql.end({ timeout: 2 });
			}
		});
	});

	it("refuses a database whose schema is newer than this build, and changes nothing", async () => {
		await withEmptyDatabase(async (url) => {
			await migrate(url);
			const sql = postgres(url, { max: 1, onnotice: () => {} });
			try {
				const future = Date.now() + 10 * 365 * 86_400_000;
				await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('from-the-future', ${future})`;
				await expect(migrate(url)).rejects.toBeInstanceOf(SchemaTooNewError);
				await expect(migrate(url)).rejects.toThrow(/newer than this build/);
				const [rows] = await sql<
					{ n: string }[]
				>`select count(*)::text as n from drizzle.__drizzle_migrations where hash = 'from-the-future'`;
				expect(rows?.n).toBe("1");
			} finally {
				await sql.end({ timeout: 2 });
			}
		});
	});

	it("releases the lock when a migration fails, so the next instance is not stuck", async () => {
		await withEmptyDatabase(async (url) => {
			const dir = mkdtempSync(join(tmpdir(), "wcws-bad-migrations-"));
			mkdirSync(join(dir, "meta"));
			writeFileSync(join(dir, "0000_bad.sql"), "this is not sql;");
			writeFileSync(
				join(dir, "meta", "_journal.json"),
				JSON.stringify({
					version: "7",
					dialect: "postgresql",
					entries: [
						{ idx: 0, version: "7", when: 1700000000000, tag: "0000_bad", breakpoints: true },
					],
				}),
			);
			await expect(migrate(url, { migrationsFolder: dir })).rejects.toThrow();
			// The default migrations still apply afterwards (the failed one rolled back and the lock is free).
			await expect(migrate(url, { lockTimeoutMs: 2000 })).resolves.toBeUndefined();
		});
	});
});
