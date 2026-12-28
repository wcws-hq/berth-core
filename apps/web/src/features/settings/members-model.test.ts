import { describe, expect, it } from "vitest";
import { memberGuard, resetLinkGuard, roleOptions } from "./members-model";

describe("roleOptions", () => {
	it("offers owner only to owners and appends custom roles", () => {
		const custom = [{ id: "rol_1", name: "Release manager" }];
		expect(roleOptions(custom, "admin").map((o) => o.value)).toEqual([
			"admin",
			"developer",
			"viewer",
			"rol_1",
		]);
		expect(roleOptions(custom, "owner").map((o) => o.value)[0]).toBe("owner");
	});

	it("keeps an unlisted current role selectable", () => {
		const options = roleOptions([], "admin", { value: "rol_9", label: "Auditor" });
		expect(options.at(-1)).toEqual({ value: "rol_9", label: "Auditor" });
	});
});

describe("memberGuard", () => {
	const members = [
		{ userId: "a", role: "owner" },
		{ userId: "b", role: "viewer" },
	];
	it("locks the only owner", () => {
		const g = memberGuard({
			target: members[0] as never,
			members,
			hasMorePages: false,
			actorRole: "owner",
		});
		expect(g.locked).toBe(true);
		expect(g.reason).toMatch(/at least one owner/);
	});
	it("does not lock when another owner exists or more pages may hold one", () => {
		const two = [...members, { userId: "c", role: "owner" }];
		expect(
			memberGuard({
				target: two[0] as never,
				members: two,
				hasMorePages: false,
				actorRole: "owner",
			}).locked,
		).toBe(false);
		expect(
			memberGuard({ target: members[0] as never, members, hasMorePages: true, actorRole: "owner" })
				.locked,
		).toBe(false);
	});
	it("blocks non-owners from touching owners but not other members", () => {
		expect(
			memberGuard({ target: members[0] as never, members, hasMorePages: false, actorRole: "admin" })
				.locked,
		).toBe(true);
		expect(
			memberGuard({ target: members[1] as never, members, hasMorePages: false, actorRole: "admin" })
				.locked,
		).toBe(false);
	});
});

describe("resetLinkGuard", () => {
	const owner = { userId: "o", role: "owner" };
	const dev = { userId: "d", role: "developer" };
	it("never offers the action on yourself, with a pointer to Account security", () => {
		const g = resetLinkGuard({ target: owner, actorUserId: "o", actorRole: "owner" });
		expect(g.locked).toBe(true);
		expect(g.reason).toMatch(/Account security/);
	});
	it("keeps owners' links for owners", () => {
		expect(resetLinkGuard({ target: owner, actorUserId: "a", actorRole: "admin" }).locked).toBe(
			true,
		);
		expect(resetLinkGuard({ target: owner, actorUserId: "p", actorRole: "owner" }).locked).toBe(
			false,
		);
	});
	it("allows an admin to reset a developer", () => {
		expect(resetLinkGuard({ target: dev, actorUserId: "a", actorRole: "admin" })).toEqual({
			locked: false,
			reason: null,
		});
	});
});
