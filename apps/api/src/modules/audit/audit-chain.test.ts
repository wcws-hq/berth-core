import { auditLog } from "@wcws/db";
import { desc } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness } from "../../../test/harness";

describe("the keyed audit chain through the API", () => {
	let h: Harness;
	let owner: Actor;
	let tenant: Actor;

	beforeAll(async () => {
		h = await createHarness();
		owner = await h.addUser(await h.createOrg("Operator"), "owner");
		tenant = await h.addUser(await h.createOrg("Tenant"), "owner");
		await owner.caller.project.create({ name: "one" });
	});
	afterAll(async () => {
		await h.close();
	});

	it("writes keyed links, and verification reports where the keyed chain starts", async () => {
		const newest = (await h.db.db.select().from(auditLog).orderBy(desc(auditLog.seq)).limit(1))[0];
		expect(newest?.hash).toMatch(/^h1\.1:[0-9a-f]{64}$/);
		const verified = await owner.caller.audit.verifyChain();
		expect(verified).toMatchObject({ valid: true });
		expect(verified.valid && typeof verified.keyedFromSeq).toBe("number");
	});

	it("exports the current head hash to the operator organization only", async () => {
		const head = await owner.caller.audit.head();
		const newest = (await h.db.db.select().from(auditLog).orderBy(desc(auditLog.seq)).limit(1))[0];
		expect(head).toMatchObject({ seq: newest?.seq, headHash: newest?.hash, keyed: true });
		expect(head.at).toBeTruthy();
		await expect(tenant.caller.audit.head()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("catches an entry edited by someone without the key", async () => {
		await h.deps.handle.sql`alter table audit_log disable trigger audit_log_no_update_delete`;
		try {
			await h.deps.handle.sql`update audit_log set resource_name = 'forged' where seq = 1`;
			expect(await owner.caller.audit.verifyChain()).toMatchObject({
				valid: false,
				brokenAtSeq: 1,
				reason: "hash_mismatch",
			});
		} finally {
			await h.deps.handle.sql`alter table audit_log enable trigger audit_log_no_update_delete`;
		}
	});
});
