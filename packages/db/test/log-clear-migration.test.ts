import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, postgresAvailable, type TestDb } from "../src/testing";

const available = await postgresAvailable();

describe.skipIf(!available)("service_log_clear migration", () => {
	let db: TestDb;
	beforeAll(async () => {
		db = await createTestDb();
	});
	afterAll(async () => {
		await db.drop();
	});

	it("creates the table with a nullable container and a time that defaults to now", async () => {
		const columns = await db.db.execute<{
			column_name: string;
			is_nullable: string;
			column_default: string | null;
		}>(
			sql`select column_name, is_nullable, column_default from information_schema.columns where table_name = 'service_log_clear' order by ordinal_position`,
		);
		expect(columns.map((c) => [c.column_name, c.is_nullable])).toEqual([
			["id", "NO"],
			["organization_id", "NO"],
			["service_id", "NO"],
			["container_id", "YES"],
			["cleared_at", "NO"],
			["cleared_by", "YES"],
		]);
		expect(columns.find((c) => c.column_name === "cleared_at")?.column_default).toBe("now()");
	});

	it("allows one marker per organization, service and container, the whole service counting as one", async () => {
		const [index] = await db.db.execute<{ indexdef: string }>(
			sql`select indexdef from pg_indexes where indexname = 'service_log_clear_target_uq'`,
		);
		expect(index?.indexdef).toContain("UNIQUE");
		expect(index?.indexdef).toContain("COALESCE(container_id, ''::text)");
	});

	it("goes with its organization and its service, and keeps a marker when the user who made it is deleted", async () => {
		const rules = await db.db.execute<{ conname: string; confdeltype: string }>(
			sql`select conname, confdeltype from pg_constraint where conrelid = 'service_log_clear'::regclass and contype = 'f'`,
		);
		const byName = new Map(rules.map((r) => [r.conname, r.confdeltype]));
		expect(byName.get("service_log_clear_organization_id_organization_id_fk")).toBe("c");
		expect(byName.get("service_log_clear_service_id_service_id_fk")).toBe("c");
		expect(byName.get("service_log_clear_cleared_by_user_id_fk")).toBe("n");
	});
});
