import { newId } from "@wcws/shared";
import { eq, sql } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	appendAudit,
	auditLog,
	customRole,
	environment,
	organization,
	PlaintextSecretError,
	project,
	scoped,
	secret,
	service,
	serviceRevision,
	toEnvelope,
	user,
	verifyAuditChain,
} from "../src";
import { ENVELOPE_COLUMNS } from "../src/envelope-columns";
import * as schema from "../src/schema";
import { createTestDb, pgError, postgresAvailable, type TestDb } from "../src/testing";

const available = await postgresAvailable();

describe("envelope column registry", () => {
	it("lists every envelope() column in the schema exactly once", () => {
		const declared = new Set(ENVELOPE_COLUMNS.map((c) => `${c.tableName}.${c.columnName}`));
		const found = new Set<string>();
		for (const value of Object.values(schema)) {
			if (typeof value !== "object" || value === null) continue;
			let config: ReturnType<typeof getTableConfig>;
			try {
				config = getTableConfig(value as PgTable);
			} catch {
				continue;
			}
			for (const col of config.columns) {
				// Envelope columns are custom text columns; branding logos are public bytea blobs.
				if (col.columnType === "PgCustomColumn" && col.getSQLType() !== "bytea") {
					found.add(`${config.name}.${col.name}`);
				}
			}
		}
		expect([...found].sort()).toEqual([...declared].sort());
		expect(declared.size).toBe(ENVELOPE_COLUMNS.length);
	});
});

describe.skipIf(!available)("db (real postgres)", () => {
	let t: TestDb;
	const orgA = newId("org");
	const orgB = newId("org");

	beforeAll(async () => {
		t = await createTestDb();
		await t.db.insert(organization).values([
			{ id: orgA, name: "A", slug: "a" },
			{ id: orgB, name: "B", slug: "b" },
		]);
	});
	afterAll(async () => {
		await t.drop();
	});

	describe("scoped repository", () => {
		it("stamps the organization on insert, even if the caller tries to forge another", async () => {
			const repo = scoped(t.db, orgA);
			const row = await repo.insert(customRole, {
				id: newId("rol"),
				name: "forge",
				organizationId: orgB,
			} as never);
			expect(row.organizationId).toBe(orgA);
		});

		it("never returns, updates or deletes another organization's rows", async () => {
			const a = scoped(t.db, orgA);
			const b = scoped(t.db, orgB);
			const row = await a.insert(project, { id: newId("prj"), name: "P", slug: "p" });
			expect(await b.select(project)).toEqual([]);
			expect(await b.selectOne(project, eq(project.id, row.id))).toBeUndefined();
			expect(await b.update(project, { name: "hijack" }, eq(project.id, row.id))).toEqual([]);
			expect(await b.remove(project, eq(project.id, row.id))).toEqual([]);
			const [still] = await a.select(project, eq(project.id, row.id));
			expect(still?.name).toBe("P");
		});

		it("rejects an empty organization id", () => {
			expect(() => scoped(t.db, "")).toThrow(/organizationId/);
		});
	});

	describe("secret columns", () => {
		it("rejects plaintext at the type boundary and accepts envelopes", async () => {
			expect(() => toEnvelope("hunter2")).toThrow(PlaintextSecretError);
			const repo = scoped(t.db, orgA);
			const prj = await repo.insert(project, { id: newId("prj"), name: "S", slug: "s" });
			const env = await repo.insert(environment, {
				id: newId("env"),
				projectId: prj.id,
				name: "prod",
				slug: "prod",
			});
			await expect(
				repo.insert(secret, {
					id: newId("sec"),
					environmentId: env.id,
					name: "BAD",
					value: "plain" as never,
				}),
			).rejects.toThrow();
			const row = await repo.insert(secret, {
				id: newId("sec"),
				environmentId: env.id,
				name: "OK",
				value: toEnvelope("wenv1.1.a.b.c"),
			});
			expect(row.value).toBe("wenv1.1.a.b.c");
		});
	});

	describe("audit log", () => {
		it("builds a valid hash chain with no gaps, also under concurrency", async () => {
			await Promise.all(
				Array.from({ length: 12 }, (_, i) =>
					appendAudit(t.db, {
						organizationId: orgA,
						actorType: "system",
						action: "settings.update",
						metadata: { i },
					}),
				),
			);
			const result = await verifyAuditChain(t.db, 5);
			expect(result.valid).toBe(true);
			expect(result.entries).toBe(12);
			const seqs = (
				await t.db.select({ seq: auditLog.seq }).from(auditLog).orderBy(auditLog.seq)
			).map((r) => r.seq);
			expect(seqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
		});

		it("rejects UPDATE, DELETE and TRUNCATE at the database level", async () => {
			expect(await pgError(t.db.update(auditLog).set({ action: "x" }))).toMatch(/append-only/);
			expect(await pgError(t.db.delete(auditLog))).toMatch(/append-only/);
			expect(await pgError(t.db.execute(sql`truncate audit_log`))).toMatch(/append-only/);
		});

		it("detects tampering when the trigger is bypassed", async () => {
			await t.sql`alter table audit_log disable trigger audit_log_no_update_delete`;
			try {
				await t.sql`update audit_log set resource_name = 'forged' where seq = 4`;
				const edited = await verifyAuditChain(t.db);
				expect(edited).toMatchObject({ valid: false, brokenAtSeq: 4, reason: "hash_mismatch" });
				await t.sql`update audit_log set resource_name = null where seq = 4`;
				expect((await verifyAuditChain(t.db)).valid).toBe(true);
				await t.sql`delete from audit_log where seq = 6`;
				expect(await verifyAuditChain(t.db)).toMatchObject({
					valid: false,
					brokenAtSeq: 7,
					reason: "gap",
				});
			} finally {
				await t.sql`alter table audit_log enable trigger audit_log_no_update_delete`;
			}
		});
	});

	describe("constraints", () => {
		it("service_revision snapshots are immutable but the image can be set once", async () => {
			const repo = scoped(t.db, orgA);
			const prj = await repo.insert(project, { id: newId("prj"), name: "R", slug: "r" });
			const env = await repo.insert(environment, {
				id: newId("env"),
				projectId: prj.id,
				name: "e",
				slug: "e",
			});
			await t.sql`insert into node (id, organization_id, name) values ('nod_t', ${orgA}, 'n1')`;
			const svc = await repo.insert(service, {
				id: newId("svc"),
				environmentId: env.id,
				name: "web",
				nodeId: "nod_t",
				spec: { source: { type: "image", image: "nginx:1" } } as never,
			});
			const rev = await repo.insert(serviceRevision, {
				id: newId("rev"),
				serviceId: svc.id,
				number: 1,
				spec: svc.spec,
				specHash: "h",
			});
			expect(
				await pgError(
					t.db.update(serviceRevision).set({ specHash: "x" }).where(eq(serviceRevision.id, rev.id)),
				),
			).toMatch(/immutable/);
			await t.db
				.update(serviceRevision)
				.set({ image: "nginx@sha256:aa" })
				.where(eq(serviceRevision.id, rev.id));
			expect(
				await pgError(
					t.db
						.update(serviceRevision)
						.set({ image: "other" })
						.where(eq(serviceRevision.id, rev.id)),
				),
			).toMatch(/set once/);
		});

		it("lets deployments queue but allows only one running deployment per service", async () => {
			const [svc] = await t.db.select().from(service).limit(1);
			const [rev] = await t.db.select().from(serviceRevision).limit(1);
			if (!svc || !rev) throw new Error("fixture missing");
			const ins = (id: string, status: string) =>
				t.sql`insert into deployment (id, organization_id, service_id, revision_id, status) values (${id}, ${orgA}, ${svc.id}, ${rev.id}, ${status})`;
			await ins("dep_1", "building");
			await ins("dep_q1", "queued");
			await ins("dep_q2", "queued");
			await expect(ins("dep_2", "deploying")).rejects.toThrow(/deployment_one_active_per_service/);
			await expect(
				t.sql`update deployment set status = 'scanning' where id = 'dep_q1'`,
			).rejects.toThrow(/deployment_one_active_per_service/);
			await ins("dep_3", "succeeded");
			await t.sql`update deployment set status = 'failed' where id = 'dep_1'`;
			await t.sql`update deployment set status = 'building' where id = 'dep_q1'`;
		});

		it("cascades organization deletion to owned rows but keeps audit rows", async () => {
			const orgC = newId("org");
			await t.db.insert(organization).values({ id: orgC, name: "C", slug: "c" });
			await scoped(t.db, orgC).insert(project, { id: newId("prj"), name: "x", slug: "x" });
			await appendAudit(t.db, {
				organizationId: orgC,
				actorType: "system",
				action: "project.create",
			});
			await t.db.delete(organization).where(eq(organization.id, orgC));
			expect(await scoped(t.db, orgC).select(project)).toEqual([]);
			const rows = await t.db.select().from(auditLog).where(eq(auditLog.organizationId, orgC));
			expect(rows).toHaveLength(1);
		});

		it("deleting a user nulls created_by references instead of failing", async () => {
			const uid = newId("usr");
			await t.db.insert(user).values({ id: uid, name: "U", email: "u@example.com" });
			const repo = scoped(t.db, orgA);
			const p = await repo.insert(project, {
				id: newId("prj"),
				name: "U",
				slug: "u",
				createdBy: uid,
			});
			await t.db.delete(user).where(eq(user.id, uid));
			const [after] = await repo.select(project, eq(project.id, p.id));
			expect(after?.createdBy).toBeNull();
		});
	});
});
