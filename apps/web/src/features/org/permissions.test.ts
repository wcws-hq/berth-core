import { ALL_PERMISSIONS, BUILTIN_ROLE_PERMISSIONS, type Permission } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	groupPermissions,
	orderedPermissions,
	togglePermission,
	toggleResource,
	toPermissionSet,
} from "./permissions";

describe("groupPermissions", () => {
	it("covers every permission exactly once", () => {
		const groups = groupPermissions([]);
		expect(groups.flatMap((g) => g.actions.map((a) => a.permission))).toEqual([...ALL_PERMISSIONS]);
	});

	it("marks owners as having everything and viewers as read-only", () => {
		expect(groupPermissions(BUILTIN_ROLE_PERMISSIONS.owner).every((g) => g.state === "all")).toBe(
			true,
		);
		const viewer = groupPermissions(BUILTIN_ROLE_PERMISSIONS.viewer);
		const project = viewer.find((g) => g.resource === "project");
		expect(project?.state).toBe("some");
		expect(project?.actions.filter((a) => a.granted).map((a) => a.action)).toEqual(["read"]);
		expect(viewer.find((g) => g.resource === "terminal")?.state).toBe("none");
	});
});

describe("certificate resource", () => {
	it("has a label, all four actions, and read-only for viewers", () => {
		const group = groupPermissions(BUILTIN_ROLE_PERMISSIONS.viewer).find(
			(g) => g.resource === "certificate",
		);
		expect(group?.label).toBe("TLS certificates");
		expect(group?.actions.map((a) => a.action)).toEqual(["read", "create", "delete", "reveal"]);
		expect(group?.actions.filter((a) => a.granted).map((a) => a.action)).toEqual(["read"]);
	});
});

describe("selection helpers", () => {
	it("toggles one permission without mutating the input", () => {
		const before = new Set<Permission>(["project:read"]);
		const after = togglePermission(before, "project:create");
		expect([...before]).toEqual(["project:read"]);
		expect(after.has("project:create")).toBe(true);
		expect(togglePermission(after, "project:create").has("project:create")).toBe(false);
	});

	it("only adds resource permissions the caller holds, and clears them on a second toggle", () => {
		const held = new Set<Permission>(["service:read", "service:deploy"]);
		const added = toggleResource(new Set(), "service", held);
		expect(orderedPermissions(added)).toEqual(["service:read", "service:deploy"]);
		const cleared = toggleResource(added, "service", held);
		expect(cleared.size).toBe(0);
	});

	it("does nothing when the caller holds none of a resource", () => {
		expect(toggleResource(new Set(), "terminal", new Set()).size).toBe(0);
	});

	it("drops unknown permission strings", () => {
		expect([...toPermissionSet(["project:read", "bogus:thing"])]).toEqual(["project:read"]);
	});
});
