import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";

describe("API keys", () => {
	let h: Harness;
	let owner: Actor;
	let other: Actor;

	beforeAll(async () => {
		h = await createHarness();
		owner = await h.addUser(await h.createOrg("Keys"), "owner");
		other = await h.addUser(await h.createOrg("Other keys"), "owner", "other");
		await owner.caller.project.create({ name: "Visible" });
	});
	afterAll(async () => {
		await h.close();
	});

	it("authenticates with a bearer key, scoped to the key's permissions and organization", async () => {
		const key = await owner.caller.me.apiKeys.create({ name: "ci", permissions: ["project:read"] });
		expect(key.key.startsWith("wcws_")).toBe(true);
		const caller = h.callerWith({ authorization: `Bearer ${key.key}` });
		expect((await caller.project.list({})).items.map((p) => p.name)).toEqual(["Visible"]);
		expect(await codeOf(() => caller.project.create({ name: "blocked" }))).toBe("FORBIDDEN");
		expect(await codeOf(() => caller.secret.reveal({ id: "sec_x" }))).toBe("FORBIDDEN");
		const me = await caller.me.get();
		expect(me.auth).toBe("apiKey");
		expect(me.permissions).toEqual(["project:read"]);
		// The x-api-key header is accepted too.
		expect(await codeOf(() => h.callerWith({ "x-api-key": key.key }).project.list({}))).toBe("OK");
	});

	it("is audited with the key as the actor", async () => {
		const key = await owner.caller.me.apiKeys.create({
			name: "deployer",
			permissions: ["project:create", "project:read"],
		});
		await h.callerWith({ authorization: `Bearer ${key.key}` }).project.create({ name: "From key" });
		const entry = (await owner.caller.audit.list({ action: "project.create" })).items.find(
			(e) => e.resourceName === "From key",
		);
		expect(entry).toMatchObject({ actorType: "apiKey", actorId: key.id });
		expect(
			(await owner.caller.audit.list({ action: "apiKey.create" })).items.length,
		).toBeGreaterThan(0);
	});

	it("never exceeds the creator's permissions and cannot mint or list keys itself", async () => {
		const viewerKeys = await h.addUser(owner.orgId, "admin", "adm");
		expect(
			await codeOf(() =>
				viewerKeys.caller.me.apiKeys.create({ name: "x", permissions: ["organization:delete"] }),
			),
		).toBe("FORBIDDEN");
		expect(
			await codeOf(() =>
				owner.caller.me.apiKeys.create({ name: "x", permissions: ["bogus:thing"] }),
			),
		).toBe("BAD_REQUEST");
		const key = await owner.caller.me.apiKeys.create({ name: "manager" });
		const viaKey = h.callerWith({ authorization: `Bearer ${key.key}` });
		expect(await codeOf(() => viaKey.me.apiKeys.create({ name: "child" }))).toBe("FORBIDDEN");
		expect(await codeOf(() => viaKey.me.apiKeys.list())).toBe("FORBIDDEN");
	});

	it("lists keys without the secret, and a revoked or foreign key stops working", async () => {
		const key = await owner.caller.me.apiKeys.create({
			name: "temp",
			permissions: ["project:read"],
		});
		const listed = await owner.caller.me.apiKeys.list();
		expect(JSON.stringify(listed)).not.toContain(key.key);
		expect(listed.find((k) => k.id === key.id)?.permissions).toEqual(["project:read"]);
		expect(await codeOf(() => other.caller.me.apiKeys.delete({ id: key.id }))).toBe("NOT_FOUND");
		expect(await other.caller.me.apiKeys.list()).toEqual([]);
		await owner.caller.me.apiKeys.delete({ id: key.id });
		expect(
			await codeOf(() => h.callerWith({ authorization: `Bearer ${key.key}` }).project.list({})),
		).toBe("UNAUTHORIZED");
		expect(
			await codeOf(() =>
				h.callerWith({ authorization: "Bearer wcws_notarealkey" }).project.list({}),
			),
		).toBe("UNAUTHORIZED");
	});

	it("stops working when the owning user leaves the organization", async () => {
		const temp = await h.addUser(owner.orgId, "admin", "leaver");
		const key = await temp.caller.me.apiKeys.create({
			name: "leaver-key",
			permissions: ["project:read"],
		});
		const caller = h.callerWith({ authorization: `Bearer ${key.key}` });
		expect(await codeOf(() => caller.project.list({}))).toBe("OK");
		await owner.caller.org.removeMember({ userId: temp.userId });
		expect(await codeOf(() => caller.project.list({}))).toBe("FORBIDDEN");
	});
});
