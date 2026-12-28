import type { Permission } from "@wcws/shared";
import type { SectionKey } from "@/ui/section-map";

export interface SettingsTab {
	id:
		| "organization"
		| "members"
		| "roles"
		| "policy"
		| "sso"
		| "api-keys"
		| "registries"
		| "certificates"
		| "dns-providers"
		| "git-providers"
		| "uploads"
		| "notifications"
		| "branding"
		| "web-server"
		| "updates"
		| "security";
	/** The section-map entry that supplies the tab's label, description, icon and colour. */
	section: SectionKey;
	path: string;
	/** Permission needed to see the tab; `null` means any signed-in user. */
	needs: Permission | null;
}

const SETTINGS_TABS: readonly SettingsTab[] = [
	{
		id: "organization",
		section: "organization",
		path: "/settings/organization",
		needs: "organization:read",
	},
	{ id: "members", section: "members", path: "/settings/members", needs: "member:read" },
	{ id: "roles", section: "roles", path: "/settings/roles", needs: "role:read" },
	{ id: "policy", section: "policy", path: "/settings/policy", needs: "settings:read" },
	{ id: "sso", section: "sso", path: "/settings/sso", needs: "sso:read" },
	{ id: "api-keys", section: "apiKeys", path: "/settings/api-keys", needs: "apiKey:read" },
	{
		id: "registries",
		section: "registries",
		path: "/settings/registries",
		needs: "registry:read",
	},
	{
		id: "certificates",
		section: "certificates",
		path: "/settings/certificates",
		needs: "certificate:read",
	},
	{
		id: "dns-providers",
		section: "dnsProviders",
		path: "/settings/dns-providers",
		needs: "dnsProvider:read",
	},
	{
		id: "git-providers",
		section: "gitProviders",
		path: "/settings/git-providers",
		needs: "gitProvider:read",
	},
	{ id: "uploads", section: "uploads", path: "/settings/uploads", needs: "service:read" },
	{
		id: "notifications",
		section: "notifications",
		path: "/settings/notifications",
		needs: "notification:read",
	},
	{ id: "branding", section: "branding", path: "/settings/branding", needs: "settings:read" },
	{ id: "web-server", section: "webServer", path: "/settings/web-server", needs: "platform:read" },
	{ id: "updates", section: "updates", path: "/settings/updates", needs: "platform:read" },
	{ id: "security", section: "account", path: "/settings/security", needs: null },
];

/** Tabs the caller may open, in display order. */
export function visibleTabs(held: ReadonlySet<Permission>): SettingsTab[] {
	return SETTINGS_TABS.filter((t) => t.needs === null || held.has(t.needs));
}

/** Where `/settings` lands: the first tab the caller can use. */
export function defaultSettingsPath(held: ReadonlySet<Permission>): string {
	return visibleTabs(held)[0]?.path ?? "/settings/security";
}
