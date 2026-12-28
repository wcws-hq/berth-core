import { enrollToken, instanceSetting } from "@wcws/db";
import { LOCAL_NODE_SETTING_KEY } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness } from "../../../test/harness";

describe("the node of the server the control plane runs on", () => {
	let h: Harness;
	let owner: Actor;
	let first: string;
	let second: string;

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Local");
		owner = await h.addUser(orgId, "owner");
		first = await h.addNode(orgId, "first");
		second = await h.addNode(orgId, "second");
	});
	afterAll(async () => {
		await h.close();
	});

	const flags = async () =>
		Object.fromEntries(
			(await owner.caller.node.list({})).items.map((n) => [n.id, n.local] as const),
		);

	it("marks no node as local on an install that never used single-server mode", async () => {
		expect(await flags()).toEqual({ [first]: false, [second]: false });
		expect((await owner.caller.node.get({ id: first })).local).toBe(false);
	});

	it("marks the node that the local join token enrolled, in the list and when read on its own", async () => {
		await h.db.db.insert(enrollToken).values({
			id: "enr_local",
			organizationId: owner.orgId,
			name: "vm",
			tokenHash: "h".repeat(64),
			runtime: "docker",
			expiresAt: new Date(Date.now() + 60_000),
			usedAt: new Date(),
			usedByNodeId: second,
		});
		await h.db.db.insert(instanceSetting).values({
			organizationId: owner.orgId,
			key: LOCAL_NODE_SETTING_KEY,
			value: { tokenId: "enr_local" },
		});
		expect(await flags()).toEqual({ [first]: false, [second]: true });
		expect((await owner.caller.node.get({ id: second })).local).toBe(true);
		expect((await owner.caller.node.rename({ id: second, name: "renamed" })).local).toBe(true);
	});

	it("does not mark a node as local for another organization's marker", async () => {
		const otherOrg = await h.createOrg("Elsewhere");
		const other = await h.addUser(otherOrg, "owner");
		const node = await h.addNode(otherOrg, "theirs");
		const items = (await other.caller.node.list({})).items;
		expect(items.find((n) => n.id === node)?.local).toBe(false);
	});
});
