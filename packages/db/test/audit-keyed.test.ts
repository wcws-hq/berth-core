import { randomBytes } from "node:crypto";
import { chainHash, Keyring } from "@wcws/crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { appendAudit, auditLog, useAuditKeyring, verifyAuditChain } from "../src";
import { createTestDb, postgresAvailable, type TestDb } from "../src/testing";

const available = await postgresAvailable();

const keyring = (versions: number[] = [1]) =>
	new Keyring(new Map(versions.map((v) => [v, randomBytes(32)])), Math.max(...versions));

describe.skipIf(!available)("keyed audit chain", () => {
	let t: TestDb;
	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t.drop();
	});
	afterEach(() => useAuditKeyring(null));

	const add = (n: number) =>
		Promise.all(
			Array.from({ length: n }, (_, i) =>
				appendAudit(t.db, {
					organizationId: null,
					actorType: "system",
					action: "settings.update",
					metadata: { i },
				}),
			),
		);
	const seqOf = async (hash: string) =>
		(await t.db.select({ seq: auditLog.seq }).from(auditLog).where(eq(auditLog.hash, hash)))[0]
			?.seq;

	it("keeps verifying the unkeyed rows that exist and marks where the keyed chain starts", async () => {
		await add(3);
		expect(await verifyAuditChain(t.db)).toMatchObject({
			valid: true,
			entries: 3,
			keyedFromSeq: null,
		});
		const keys = keyring();
		useAuditKeyring(keys);
		const first = await appendAudit(t.db, {
			organizationId: null,
			actorType: "system",
			action: "settings.update",
		});
		await add(2);
		expect(first.hash).toMatch(/^h1\.1:[0-9a-f]{64}$/);
		const verified = await verifyAuditChain(t.db);
		expect(verified).toMatchObject({ valid: true, entries: 6, keyedFromSeq: 4 });
		expect(await seqOf(first.hash)).toBe(4);
		// What the chain was keyed with is not something the database holds.
		const stored = JSON.stringify(await t.db.select().from(auditLog));
		expect(stored).not.toContain(keys.deriveKey("audit-chain").toString("hex"));
	});

	it("cannot be verified without the key, or with another one", async () => {
		const result = await verifyAuditChain(t.db);
		expect(result).toMatchObject({ valid: false, brokenAtSeq: 4, reason: "key_unavailable" });
		useAuditKeyring(keyring());
		expect(await verifyAuditChain(t.db)).toMatchObject({
			valid: false,
			brokenAtSeq: 4,
			reason: "hash_mismatch",
		});
	});

	it("catches an edit by someone who can write the table but has no key, even when they rebuild the links", async () => {
		const keys = keyring();
		const db2 = await createTestDb();
		try {
			useAuditKeyring(keys);
			await Promise.all(
				Array.from({ length: 4 }, () =>
					appendAudit(db2.db, {
						organizationId: null,
						actorType: "system",
						action: "settings.update",
					}),
				),
			);
			expect((await verifyAuditChain(db2.db)).valid).toBe(true);
			await db2.sql`alter table audit_log disable trigger audit_log_no_update_delete`;
			try {
				// The forger edits entry 2 and recomputes every later link with the best they can do: plain SHA-256.
				await db2.sql`update audit_log set resource_name = 'forged' where seq = 2`;
				const rows = await db2.db.select().from(auditLog).orderBy(auditLog.seq);
				let prev = rows[0]?.hash ?? "";
				for (const row of rows.slice(1)) {
					const fields = {
						id: row.id,
						seq: row.seq,
						organizationId: row.organizationId,
						actorType: row.actorType,
						actorId: row.actorId,
						actorLabel: row.actorLabel,
						action: row.action,
						resourceType: row.resourceType,
						resourceId: row.resourceId,
						resourceName: row.resourceName,
						metadata: row.metadata,
						ip: row.ip,
						userAgent: row.userAgent,
						requestId: row.requestId,
						ts: row.ts.toISOString(),
					};
					const forged = `h1.1:${chainHash(prev, fields)}`;
					await db2.sql`update audit_log set prev_hash = ${prev}, hash = ${forged} where seq = ${row.seq}`;
					prev = forged;
				}
				expect(await verifyAuditChain(db2.db)).toMatchObject({
					valid: false,
					reason: "hash_mismatch",
				});
			} finally {
				await db2.sql`alter table audit_log enable trigger audit_log_no_update_delete`;
			}
		} finally {
			await db2.drop();
		}
	});

	it("refuses an unkeyed entry after keyed ones", async () => {
		const db2 = await createTestDb();
		try {
			const same = keyring();
			useAuditKeyring(same);
			await appendAudit(db2.db, { organizationId: null, actorType: "system", action: "a.b" });
			useAuditKeyring(null);
			await appendAudit(db2.db, { organizationId: null, actorType: "system", action: "a.c" });
			useAuditKeyring(same);
			expect(await verifyAuditChain(db2.db)).toMatchObject({
				valid: false,
				brokenAtSeq: 2,
				reason: "downgrade",
			});
		} finally {
			await db2.drop();
		}
	});

	it("keeps verifying entries written under an older master key version after a rotation", async () => {
		const db2 = await createTestDb();
		try {
			const master1 = randomBytes(32);
			const before = new Keyring(new Map([[1, master1]]), 1);
			useAuditKeyring(before);
			await appendAudit(db2.db, { organizationId: null, actorType: "system", action: "x.one" });
			const after = new Keyring(
				new Map([
					[1, master1],
					[2, randomBytes(32)],
				]),
				2,
			);
			useAuditKeyring(after);
			const second = await appendAudit(db2.db, {
				organizationId: null,
				actorType: "system",
				action: "x.two",
			});
			expect(second.hash.startsWith("h1.2:")).toBe(true);
			expect(await verifyAuditChain(db2.db)).toMatchObject({ valid: true, entries: 2 });
		} finally {
			await db2.drop();
		}
	});
});
