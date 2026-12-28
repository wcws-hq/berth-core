import type { SectionKey } from "@/ui/section-map";
import type { HelpSectionId } from "./guide-library";

/** `section/slug` of a guide under docs/help, without the `.md`. */
export type GuidePath = `${HelpSectionId}/${string}`;

/**
 * The one place that says which guide explains which page. Keys are the section ids the console
 * already uses for its headers (see ui/section-map.ts), so a section header shows its help link
 * without the page doing anything. A key that is missing here simply has no link.
 * Every value must be a guide that exists: help-links.test.ts and `pnpm help:check` both verify it.
 */
export const HELP_LINKS: Readonly<Partial<Record<SectionKey, GuidePath>>> = {
	// projects, servers and the pages around them
	projects: "getting-started/deploy-your-first-app",
	stacks: "apps/deploy-with-compose",
	templates: "apps/one-click-templates",
	secrets: "apps/environment-variables-and-secrets",
	deployments: "apps/deploy-strategies-and-rollbacks",
	servers: "getting-started/connect-your-first-server",
	docker: "operate/docker-servers",
	cleanup: "operate/docker-servers",
	databases: "apps/databases",
	backups: "apps/backups-and-restore",
	destinations: "operate/backup-destinations",
	schedules: "apps/scheduled-jobs",

	// observe
	monitoring: "operate/monitoring-and-requests",
	requests: "operate/monitoring-and-requests",
	uptime: "operate/uptime-and-status-pages",
	logs: "apps/logs-metrics-and-terminal",
	metrics: "apps/logs-metrics-and-terminal",
	terminal: "apps/logs-metrics-and-terminal",
	audit: "operate/audit-log",
	"platform-logs": "operate/troubleshooting",

	// the panels of a service
	source: "apps/deploy-from-an-image",
	ports: "apps/ports-and-networking",
	publishedPorts: "apps/ports-and-networking",
	environment: "apps/environment-variables-and-secrets",
	configFiles: "apps/config-files",
	volumes: "apps/volumes",
	domains: "apps/domains-and-https",
	redirects: "apps/redirects-and-basic-auth",
	basicAuth: "apps/redirects-and-basic-auth",
	health: "apps/health-checks",
	strategy: "apps/deploy-strategies-and-rollbacks",
	scaling: "apps/autoscaling-and-sleep",
	security: "operate/security-checklist",
	triggers: "operate/git-providers-and-webhooks",

	// settings pages
	organization: "operate/users-roles-and-sso",
	members: "operate/users-roles-and-sso",
	roles: "operate/users-roles-and-sso",
	policy: "operate/security-checklist",
	sso: "operate/users-roles-and-sso",
	apiKeys: "operate/api-keys",
	registries: "operate/registries",
	certificates: "apps/custom-certificates",
	gitProviders: "operate/git-providers-and-webhooks",
	uploads: "apps/deploy-from-a-zip",
	notifications: "operate/notifications",
	dnsProviders: "apps/cloudflare-and-dns-providers",
	branding: "operate/branding",
	webServer: "operate/platform-backups",
	updates: "operate/updates-and-releases",
	account: "operate/security-checklist",
};

/** Guides the Help landing page suggests first. Missing ones are skipped. */
export const POPULAR_GUIDES: readonly GuidePath[] = [
	"getting-started/install-on-a-server",
	"getting-started/deploy-your-first-app",
	"apps/domains-and-https",
	"apps/environment-variables-and-secrets",
	"apps/deploy-from-git",
	"apps/backups-and-restore",
	"operate/troubleshooting",
];

/** The route of the guide that explains a page, or undefined when the page has none. */
export function helpRouteFor(topic: SectionKey): string | undefined {
	const path = HELP_LINKS[topic];
	return path === undefined ? undefined : `/help/${path}`;
}
