import { BUILTIN_ROLE_PERMISSIONS } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { defaultSettingsPath, visibleTabs } from "./settings-nav";

describe("settings navigation", () => {
	it("gives owners every tab and others only what they can read", () => {
		expect(visibleTabs(new Set(BUILTIN_ROLE_PERMISSIONS.owner)).map((t) => t.id)).toEqual([
			"organization",
			"members",
			"roles",
			"policy",
			"sso",
			"api-keys",
			"registries",
			"certificates",
			"dns-providers",
			"git-providers",
			"uploads",
			"notifications",
			"branding",
			"web-server",
			"updates",
			"security",
		]);
		expect(visibleTabs(new Set(["member:read"])).map((t) => t.id)).toEqual(["members", "security"]);
		// Instance facts are for owners and admins; developers and viewers never see the tab.
		expect(visibleTabs(new Set(BUILTIN_ROLE_PERMISSIONS.admin)).map((t) => t.id)).toEqual(
			expect.arrayContaining(["web-server", "updates"]),
		);
		for (const role of ["developer", "viewer"] as const) {
			const tabs = visibleTabs(new Set(BUILTIN_ROLE_PERMISSIONS[role])).map((t) => t.id);
			expect(tabs).not.toContain("web-server");
			expect(tabs).not.toContain("updates");
		}
		// Developers pick a DNS provider for a domain, so they may read the list; sign-in configuration stays with admins.
		const viewer = visibleTabs(new Set(BUILTIN_ROLE_PERMISSIONS.viewer)).map((t) => t.id);
		expect(viewer).toContain("dns-providers");
		expect(viewer).not.toContain("sso");
	});

	it("falls back to account security with no permissions", () => {
		expect(defaultSettingsPath(new Set())).toBe("/settings/security");
		expect(defaultSettingsPath(new Set(BUILTIN_ROLE_PERMISSIONS.admin))).toBe(
			"/settings/organization",
		);
	});
});
