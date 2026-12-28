import type { Permission } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import type { Membership } from "./access";
import {
	holdsOperatorPermission,
	isOperatorPermission,
	OPERATOR_REFUSAL,
	requireOperatorPermission,
	visiblePermissions,
} from "./operator";

const org = (isOperator: boolean): Membership => ({
	orgId: "org_1",
	slug: "one",
	name: "One",
	role: "owner",
	isOperator,
});
const perms = (...p: Permission[]): ReadonlySet<Permission> => new Set(p);

describe("instance operator", () => {
	it("is held only by the operator organization and only with the permission", () => {
		const held = perms("platform:backup", "settings:update");
		expect(holdsOperatorPermission({ org: org(true), perms: held }, "platform:backup")).toBe(true);
		expect(holdsOperatorPermission({ org: org(true), perms: perms() }, "platform:backup")).toBe(
			false,
		);
		expect(holdsOperatorPermission({ org: org(false), perms: held }, "platform:backup")).toBe(
			false,
		);
		expect(holdsOperatorPermission({ org: null, perms: held }, "platform:backup")).toBe(false);
	});

	it("refuses with a clear message outside the operator organization", () => {
		expect(() =>
			requireOperatorPermission(
				{ org: org(false), perms: perms("platform:read") },
				"platform:read",
			),
		).toThrow(OPERATOR_REFUSAL);
		expect(() =>
			requireOperatorPermission({ org: org(true), perms: perms("platform:read") }, "platform:read"),
		).not.toThrow();
	});

	it("leaves operator-only permissions out of what other organizations are shown", () => {
		const held = perms("platform:read", "platform:backup", "service:create");
		expect(isOperatorPermission("platform:update")).toBe(true);
		expect(isOperatorPermission("service:create")).toBe(false);
		expect(visiblePermissions({ org: org(false), perms: held })).toEqual(["service:create"]);
		expect(visiblePermissions({ org: org(true), perms: held }).sort()).toEqual([
			"platform:backup",
			"platform:read",
			"service:create",
		]);
	});
});
