import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, pgError, postgresAvailable, type TestDb } from "../src/testing";

const available = await postgresAvailable();

describe.skipIf(!available)("service_image_scan migration", () => {
	let db: TestDb;
	beforeAll(async () => {
		db = await createTestDb();
	});
	afterAll(async () => {
		await db.drop();
	});

	it("keeps one row per service, with the result columns empty until a scan succeeded and not out of date", async () => {
		const columns = await db.db.execute<{
			column_name: string;
			is_nullable: string;
			column_default: string | null;
		}>(
			sql`select column_name, is_nullable, column_default from information_schema.columns where table_name = 'service_image_scan' order by ordinal_position`,
		);
		expect(columns.map((c) => [c.column_name, c.is_nullable])).toEqual([
			["service_id", "NO"],
			["organization_id", "NO"],
			["image", "NO"],
			["status", "NO"],
			["counts", "YES"],
			["fixable", "YES"],
			["findings", "YES"],
			["db_updated_at", "YES"],
			["message", "YES"],
			["stale", "NO"],
			["started_at", "NO"],
			["finished_at", "YES"],
		]);
		expect(columns.find((c) => c.column_name === "stale")?.column_default).toBe("false");
		const [key] = await db.db.execute<{ column_name: string }>(
			sql`select a.attname as column_name from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey) where i.indrelid = 'service_image_scan'::regclass and i.indisprimary`,
		);
		expect(key?.column_name).toBe("service_id");
	});

	it("goes with its service and its organization", async () => {
		const rules = await db.db.execute<{ conname: string; confdeltype: string }>(
			sql`select conname, confdeltype from pg_constraint where conrelid = 'service_image_scan'::regclass and contype = 'f'`,
		);
		const byName = new Map(rules.map((r) => [r.conname, r.confdeltype]));
		expect(byName.get("service_image_scan_service_id_service_id_fk")).toBe("c");
		expect(byName.get("service_image_scan_organization_id_organization_id_fk")).toBe("c");
	});

	it("only accepts the four known statuses", async () => {
		const [check] = await db.db.execute<{ def: string }>(
			sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'service_image_scan_status_chk'`,
		);
		for (const status of ["running", "clean", "found", "failed"]) {
			expect(check?.def).toContain(`'${status}'`);
		}
		expect(
			await pgError(
				db.db.execute(
					sql`insert into service_image_scan (service_id, organization_id, image, status, started_at) values ('svc_x', 'org_x', 'nginx:1', 'bogus', now())`,
				),
			),
		).toMatch(/service_image_scan_status_chk|violates/);
	});
});
