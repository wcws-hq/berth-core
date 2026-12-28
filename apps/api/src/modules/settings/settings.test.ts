import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness } from "../../../test/harness";

describe("settings.update has PATCH semantics", () => {
	let h: Harness;
	let owner: Actor;

	beforeAll(async () => {
		h = await createHarness();
		owner = await h.addUser(await h.createOrg("Settings"), "owner");
	});
	afterAll(async () => {
		await h.close();
	});

	it("changes only the keys that are sent", async () => {
		await owner.caller.settings.update({ blockLatestTag: true, maxReplicas: 3, scanImages: true });
		const next = await owner.caller.settings.update({ baseDomain: "apps.example.com" });
		expect(next.baseDomain).toBe("apps.example.com");
		expect(next.blockLatestTag).toBe(true);
		expect(next.maxReplicas).toBe(3);
		expect(next.scanImages).toBe(true);
		expect(await owner.caller.settings.get()).toEqual(next);
	});

	it("an empty patch changes nothing and the full policy still works", async () => {
		const before = await owner.caller.settings.get();
		expect(await owner.caller.settings.update({})).toEqual(before);
		const sent = await owner.caller.settings.update({ ...before, allowPublishedPorts: true });
		expect(sent.allowPublishedPorts).toBe(true);
		expect(sent.blockLatestTag).toBe(before.blockLatestTag);
	});

	it("still validates the keys it is given", async () => {
		await expect(owner.caller.settings.update({ maxReplicas: 0 })).rejects.toThrow();
		await expect(owner.caller.settings.update({ baseDomain: "not a host" })).rejects.toThrow();
	});
});
