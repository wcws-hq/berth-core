import { describe, expect, it } from "vitest";
import { MOVE_DATA_NOTICE, moveAvailability, moveTargets, resolveTarget } from "./move-model";
import type { NodeOption } from "./nodes";

const node = (id: string, status: NodeOption["status"], name = id): NodeOption => ({
	id,
	name,
	runtime: "docker",
	status,
	hostname: null,
});

describe("moveTargets", () => {
	const options = [
		node("a", "online", "alpha"),
		node("b", "offline", "bravo"),
		node("c", "revoked", "charlie"),
		node("d", "online", "delta"),
		node("e", "pending", "echo"),
	];

	it("drops the current and revoked nodes and disables unreachable ones, usable first", () => {
		const targets = moveTargets(options, "a");
		expect(targets.map((t) => t.id)).toEqual(["d", "b", "e"]);
		expect(targets.map((t) => t.disabled)).toEqual([false, true, true]);
		expect(targets[1]?.hint).toBe("Offline");
	});

	it("resolves the choice only to a usable node", () => {
		const targets = moveTargets(options, "a");
		expect(resolveTarget(targets, "d")?.id).toBe("d");
		expect(resolveTarget(targets, "b")?.id).toBe("d");
		expect(resolveTarget(targets, null)?.id).toBe("d");
		expect(resolveTarget(moveTargets([node("a", "online")], "a"), null)).toBeNull();
	});

	it("always states that volume data is not migrated", () => {
		expect(MOVE_DATA_NOTICE).toMatch(/not migrated/);
	});
});

describe("moveAvailability", () => {
	const status = (over: Record<string, unknown>) =>
		({
			serviceId: "svc_1",
			desiredState: "running",
			node: { id: "n", name: "n", status: "online", online: true },
			activeRevision: null,
			latestDeployment: null,
			runtime: null,
			runtimeNote: null,
			...over,
		}) as Parameters<typeof moveAvailability>[0];

	it("allows an idle running service", () => {
		expect(moveAvailability(status({}))).toEqual({ allowed: true });
	});

	it("refuses unplaced, stopped and busy services with a reason", () => {
		expect(moveAvailability(undefined)).toMatchObject({ allowed: false });
		expect(moveAvailability(status({ desiredState: "stopped" }))).toMatchObject({
			allowed: false,
			reason: expect.stringMatching(/Start/),
		});
		expect(moveAvailability(status({ latestDeployment: { status: "deploying" } }))).toMatchObject({
			allowed: false,
			reason: expect.stringMatching(/in progress/),
		});
	});
});
