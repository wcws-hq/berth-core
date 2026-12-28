import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_FOLDER, migrate } from "../src";
import { adminDatabaseUrl, postgresAvailable } from "../src/testing";

const available = await postgresAvailable();

const OPERATOR_MIGRATION = "0021_operator_organization";

/** A copy of the shipped migrations folder that stops before the operator migration. */
function foldersBeforeOperatorMigration(): string {
	const dir = mkdtempSync(join(tmpdir(), "wcws-pre-operator-"));
	mkdirSync(join(dir, "meta"));
	const journal = JSON.parse(
		readFileSync(join(DEFAULT_MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	const before = journal.entries.filter((e) => e.tag < OPERATOR_MIGRATION);
	for (const e of before) {
		copyFileSync(join(DEFAULT_MIGRATIONS_FOLDER, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	}
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries: before }),
	);
	return dir;
}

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

describe.skipIf(!available)("operator organization migration", () => {
	it("marks the oldest existing organization as the operator and nobody else", async () => {
		await withEmptyDatabase(async (url) => {
			await migrate(url, { migrationsFolder: foldersBeforeOperatorMigration() });
			const sql = postgres(url, { max: 1, onnotice: () => {} });
			try {
				await sql`insert into organization (id, name, slug, created_at) values
					('org_newer', 'Newer', 'newer', '2026-03-01T00:00:00Z'),
					('org_oldest', 'Oldest', 'oldest', '2026-01-01T00:00:00Z'),
					('org_middle', 'Middle', 'middle', '2026-02-01T00:00:00Z')`;
				await migrate(url);
				const rows = await sql<
					{ id: string; is_operator: boolean }[]
				>`select id, is_operator from organization order by id`;
				expect(Object.fromEntries(rows.map((r) => [r.id, r.is_operator]))).toEqual({
					org_middle: false,
					org_newer: false,
					org_oldest: true,
				});
			} finally {
				await sql.end({ timeout: 2 });
			}
		});
	});

	it("leaves a database with no organization without an operator, and allows one at most", async () => {
		await withEmptyDatabase(async (url) => {
			await migrate(url);
			const sql = postgres(url, { max: 1, onnotice: () => {} });
			try {
				const [none] = await sql<
					{ n: string }[]
				>`select count(*)::text as n from organization where is_operator`;
				expect(none?.n).toBe("0");
				await sql`insert into organization (id, name, slug, is_operator) values ('org_a', 'A', 'a', true)`;
				await expect(
					sql`insert into organization (id, name, slug, is_operator) values ('org_b', 'B', 'b', true)`,
				).rejects.toThrow();
				await sql`insert into organization (id, name, slug) values ('org_c', 'C', 'c')`;
			} finally {
				await sql.end({ timeout: 2 });
			}
		});
	});
});
