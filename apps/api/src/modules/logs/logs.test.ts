import { getLogger } from "@wcws/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";

describe("platform logs", () => {
	let h: Harness;
	let owner: Actor;
	let viewer: Actor;
	let developer: Actor;
	let orgId: string;
	const log = getLogger("logs-test");

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Logs");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
	});
	afterAll(async () => {
		await h.close();
	});

	it("queries the ring buffer with filters and exposes module names", async () => {
		log.info({ marker: 1 }, "platform-log-needle first");
		log.warn("platform-log-needle second");
		const all = await owner.caller.logs.platform.query({ search: "platform-log-needle" });
		expect(all.records.map((r) => r.msg)).toEqual([
			"platform-log-needle first",
			"platform-log-needle second",
		]);
		const warn = await owner.caller.logs.platform.query({
			search: "platform-log-needle",
			level: "warn",
		});
		expect(warn.records).toHaveLength(1);
		expect((await owner.caller.logs.platform.modules()).modules).toContain("logs-test");
		expect(await codeOf(() => owner.caller.logs.platform.query({ limit: 201 }))).toBe(
			"BAD_REQUEST",
		);
	});

	it("requires logs:read (viewers do not have it)", async () => {
		expect(await codeOf(() => viewer.caller.logs.platform.query({}))).toBe("FORBIDDEN");
	});

	it("hides entries produced while serving another organization and scrubs credentials", async () => {
		const other = await h.createOrg("Other logs");
		const intruder = await h.addUser(other, "owner", "logother");
		await intruder.caller.project.create({ name: "other-org-project" });
		const seen = await owner.caller.logs.platform.query({ search: "other-org-project" });
		expect(seen.records).toEqual([]);
		log.info("token Bearer abcdefghijklmnop12345 leaked");
		const rec = await owner.caller.logs.platform.query({ search: "leaked" });
		expect(rec.records[0]?.msg).toContain("Bearer [redacted]");
	});

	it("tails new records over a subscription", async () => {
		const stream = await owner.caller.logs.platform.tail({ search: "tail-needle" });
		const iterator = stream[Symbol.asyncIterator]();
		setTimeout(() => log.info("tail-needle arrives"), 50);
		const first = await iterator.next();
		expect(first.done).toBe(false);
		expect(first.value?.records.map((r: { msg: string }) => r.msg)).toContain(
			"tail-needle arrives",
		);
		await iterator.return?.();
	});

	it("shows organization-less records and raw error objects to admins only, scrubbed", async () => {
		log.info(
			{ err: { message: "failed with Bearer abcdefghijklmnop12345", code: "X" }, ip: "10.1.2.3" },
			"scope-needle instance record",
		);
		log.info({ orgId, ip: "10.9.9.9", err: { message: "boom" } }, "scope-needle own record");
		log.info({ orgId: "org_someone_else" }, "scope-needle foreign record");

		const admin = await owner.caller.logs.platform.query({ search: "scope-needle" });
		expect(admin.records.map((r) => r.msg)).toEqual([
			"scope-needle instance record",
			"scope-needle own record",
		]);
		expect(JSON.stringify(admin.records)).not.toContain("abcdefghijklmnop12345");
		expect(JSON.stringify(admin.records[0]?.err)).toContain("Bearer [redacted]");

		const member = await developer.caller.logs.platform.query({ search: "scope-needle" });
		expect(member.records.map((r) => r.msg)).toEqual(["scope-needle own record"]);
		expect(member.records[0]).not.toHaveProperty("err");
		expect(member.records[0]).not.toHaveProperty("ip");
		// The search cannot be used to probe fields the caller does not receive.
		expect((await developer.caller.logs.platform.query({ search: "10.9.9.9" })).records).toEqual(
			[],
		);
		expect(
			(await developer.caller.logs.platform.query({ search: "org_someone_else" })).records,
		).toEqual([]);
	});

	it("keeps organization-less records away from owners and admins of organizations that do not run the instance", async () => {
		const tenant = await h.addUser(await h.createOrg("Tenant logs"), "owner", "tenantlogs");
		const tenantAdmin = await h.addUser(tenant.orgId, "admin", "tenantadmin");
		log.info(
			{ ip: "10.7.7.7", path: "/hooks/deploy/svc_x/not-a-real-token" },
			"unscoped-needle instance record",
		);
		log.info({ orgId: tenant.orgId, ip: "10.8.8.8" }, "unscoped-needle tenant record");

		for (const actor of [tenant, tenantAdmin]) {
			const seen = await actor.caller.logs.platform.query({ search: "unscoped-needle" });
			expect(seen.records.map((r) => r.msg)).toEqual(["unscoped-needle tenant record"]);
			expect(JSON.stringify(seen.records)).not.toContain("not-a-real-token");
			// The search cannot be used to find records the caller may not see.
			const probe = await actor.caller.logs.platform.query({ search: "not-a-real-token" });
			expect(probe.records).toEqual([]);
		}
		const stream = await tenantAdmin.caller.logs.platform.tail({ search: "unscoped-tail" });
		const iterator = stream[Symbol.asyncIterator]();
		// Same pattern as the tail test above: the subscription polls the ring buffer, so the records are written once it runs.
		setTimeout(() => {
			log.info("unscoped-tail instance record");
			log.info({ orgId: tenantAdmin.orgId }, "unscoped-tail tenant record");
		}, 50);
		const first = await iterator.next();
		expect(first.value?.records.map((r: { msg: string }) => r.msg)).toEqual([
			"unscoped-tail tenant record",
		]);
		await iterator.return?.();

		// The operator organization's owner still sees the instance records, and never another tenant's.
		const operator = await owner.caller.logs.platform.query({ search: "unscoped-needle" });
		expect(operator.records.map((r) => r.msg)).toEqual(["unscoped-needle instance record"]);
	});
});
