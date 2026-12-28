import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { DEFAULT_MIGRATIONS_FOLDER, migrate } from "../src";
import { adminDatabaseUrl, postgresAvailable } from "../src/testing";

const available = await postgresAvailable();

const MIGRATION = "0023_unique_pending_invitation";

/** A copy of the shipped migrations that stops before the unique pending invitation index. */
function foldersBeforeMigration(): string {
	const dir = mkdtempSync(join(tmpdir(), "wcws-pre-invitation-"));
	mkdirSync(join(dir, "meta"));
	const journal = JSON.parse(
		readFileSync(join(DEFAULT_MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	const before = journal.entries.filter((e) => e.tag < MIGRATION);
	for (const e of before) {
		copyFileSync(join(DEFAULT_MIGRATIONS_FOLDER, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
	}
	writeFileSync(
		join(dir, "meta", "_journal.json"),
		JSON.stringify({ ...journal, entries: before }),
	);
	return dir;
}

describe.skipIf(!available)("unique pending invitation migration", () => {
	it("keeps the newest pending invitation per organization and address, retires the rest and expired ones", async () => {
		const adminUrl = adminDatabaseUrl();
		if (!adminUrl) throw new Error("no admin url");
		const name = `wcws_test_${randomBytes(6).toString("hex")}`;
		const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
		await admin.unsafe(`create database ${name}`);
		const url = new URL(adminUrl);
		url.pathname = `/${name}`;
		try {
			await migrate(url.toString(), { migrationsFolder: foldersBeforeMigration() });
			const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
			try {
				await sql`insert into "user" (id, name, email) values ('u1', 'U', 'u@example.com')`;
				await sql`insert into organization (id, name, slug) values ('o1', 'O1', 'o1'), ('o2', 'O2', 'o2')`;
				await sql`insert into invitation (id, organization_id, email, status, expires_at, created_at, inviter_id) values
					('old', 'o1', 'dup@example.com', 'pending', now() + interval '1 day', now() - interval '2 hours', 'u1'),
					('new', 'o1', 'Dup@Example.com', 'pending', now() + interval '1 day', now() - interval '1 hour', 'u1'),
					('elsewhere', 'o2', 'dup@example.com', 'pending', now() + interval '1 day', now(), 'u1'),
					('lapsed', 'o1', 'lapsed@example.com', 'pending', now() - interval '1 day', now() - interval '3 days', 'u1'),
					('done', 'o1', 'dup@example.com', 'accepted', now() + interval '1 day', now(), 'u1')`;
				await migrate(url.toString());
				const rows = await sql<
					{ id: string; status: string }[]
				>`select id, status from invitation order by id`;
				expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
					done: "accepted",
					elsewhere: "pending",
					lapsed: "expired",
					new: "pending",
					old: "revoked",
				});
				await expect(
					sql`insert into invitation (id, organization_id, email, status, expires_at, inviter_id)
						values ('third', 'o1', 'DUP@example.com', 'pending', now() + interval '1 day', 'u1')`,
				).rejects.toThrow();
			} finally {
				await sql.end({ timeout: 2 });
			}
		} finally {
			await admin.unsafe(`drop database if exists ${name} with (force)`);
			await admin.end({ timeout: 2 });
		}
	});
});
