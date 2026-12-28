import { auditLog, secret } from "@wcws/db";
import { pgError } from "@wcws/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../test/harness";

describe("audit chain and secret handling", () => {
	let h: Harness;
	let owner: Actor;
	let envId: string;
	const PLAINTEXT = "hunter2-very-secret-value";

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Auditing");
		owner = await h.addUser(orgId, "owner");
		const project = await owner.caller.project.create({ name: "P" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "prod" })).id;
	});
	afterAll(async () => {
		await h.close();
	});

	it("records mutations with the actor and keeps a valid chain", async () => {
		const created = await owner.caller.secret.create({
			environmentId: envId,
			name: "API_TOKEN",
			value: PLAINTEXT,
		});
		const page = await owner.caller.audit.list({ action: "secret.create" });
		expect(page.items).toHaveLength(1);
		expect(page.items[0]).toMatchObject({
			resourceId: created.id,
			resourceName: "API_TOKEN",
			actorId: owner.userId,
			actorType: "user",
		});
		const verified = await owner.caller.audit.verifyChain();
		expect(verified).toMatchObject({ valid: true });
	});

	it("never returns a secret value except through reveal, and reveal is audited", async () => {
		const created = await owner.caller.secret.create({
			environmentId: envId,
			name: "DB_PASSWORD",
			value: PLAINTEXT,
		});
		const everything = JSON.stringify([
			created,
			await owner.caller.secret.list({ environmentId: envId }),
			await owner.caller.audit.list({}),
		]);
		expect(everything).not.toContain(PLAINTEXT);

		const [row] = await h.db.db.select().from(secret);
		expect(row?.value.startsWith("wenv1.")).toBe(true);
		expect(JSON.stringify(await h.db.db.select().from(auditLog))).not.toContain(PLAINTEXT);

		const before = (await owner.caller.audit.list({ action: "secret.reveal" })).items.length;
		const revealed = await owner.caller.secret.reveal({ id: created.id });
		expect(revealed.value).toBe(PLAINTEXT);
		const after = await owner.caller.audit.list({ action: "secret.reveal" });
		expect(after.items.length).toBe(before + 1);
		expect(after.items[0]).toMatchObject({ resourceId: created.id, action: "secret.reveal" });
	});

	it("binds ciphertext to its row: a copied envelope does not decrypt elsewhere", async () => {
		const a = await owner.caller.secret.create({
			environmentId: envId,
			name: "A",
			value: "value-a",
		});
		const b = await owner.caller.secret.create({
			environmentId: envId,
			name: "B",
			value: "value-b",
		});
		const rows = await h.db.db.select().from(secret);
		const rowA = rows.find((r) => r.id === a.id);
		if (!rowA) throw new Error("row missing");
		await h.db.sql`update secret set value = ${rowA.value} where id = ${b.id}`;
		expect(await codeOf(() => owner.caller.secret.reveal({ id: b.id }))).toBe(
			"INTERNAL_SERVER_ERROR",
		);
	});

	it("rejects secret updates in place and refuses to delete a secret a service uses", async () => {
		const s = await owner.caller.secret.create({ environmentId: envId, name: "USED", value: "v" });
		const updated = await owner.caller.secret.update({ id: s.id, value: "v2" });
		expect(updated).not.toHaveProperty("value");
		expect((await owner.caller.secret.reveal({ id: s.id })).value).toBe("v2");
		const nodeId = await h.addNode(owner.orgId);
		await owner.caller.service.create({
			environmentId: envId,
			name: "uses-secret",
			spec: {
				source: { type: "image", image: "nginx:1.27.2" },
				nodeId,
				secretEnv: [{ name: "TOKEN", secretName: "USED" }],
			},
		});
		expect(await codeOf(() => owner.caller.secret.delete({ id: s.id }))).toBe("CONFLICT");
	});

	it("blocks UPDATE and DELETE on audit_log at the database", async () => {
		expect(await pgError(h.db.sql`update audit_log set action = 'x'`)).toMatch(/append-only/);
		expect(await pgError(h.db.sql`delete from audit_log`)).toMatch(/append-only/);
	});

	it("detects tampering and reports the broken position", async () => {
		await h.db.sql`alter table audit_log disable trigger audit_log_no_update_delete`;
		try {
			const [victim] = await h.db.db.select().from(auditLog).orderBy(auditLog.seq).limit(1);
			if (!victim) throw new Error("no audit rows");
			await h.db.sql`update audit_log set actor_label = 'someone-else' where id = ${victim.id}`;
			const result = await owner.caller.audit.verifyChain();
			expect(result).toMatchObject({
				valid: false,
				brokenAtSeq: victim.seq,
				reason: "hash_mismatch",
			});
			await h.db
				.sql`update audit_log set actor_label = ${victim.actorLabel} where id = ${victim.id}`;
			expect(await owner.caller.audit.verifyChain()).toMatchObject({ valid: true });
		} finally {
			await h.db.sql`alter table audit_log enable trigger audit_log_no_update_delete`;
		}
	});

	it("paginates with a cursor and honours filters", async () => {
		const first = await owner.caller.audit.list({ limit: 2 });
		expect(first.items).toHaveLength(2);
		expect(first.nextCursor).not.toBeNull();
		const second = await owner.caller.audit.list({
			limit: 2,
			cursor: first.nextCursor ?? undefined,
		});
		expect(second.items[0]?.seq).toBeLessThan(first.items[1]?.seq ?? 0);
		const filtered = await owner.caller.audit.list({ action: "project.create" });
		expect(filtered.items.every((e) => e.action === "project.create")).toBe(true);
		expect(await codeOf(() => owner.caller.audit.list({ limit: 201 }))).toBe("BAD_REQUEST");
	});
});
