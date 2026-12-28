import type { SectionKey, SectionTone } from "@/ui/section-map";

export type SectionId =
	| "overview"
	| "projects"
	| "secrets"
	| "deployments"
	| "templates"
	| "nodes"
	| "databases"
	| "backups"
	| "schedules"
	| "logs"
	| "audit"
	| "platform-logs"
	| "monitoring"
	| "uptime"
	| "requests"
	| "docker"
	| "settings"
	| "help";

export interface NavItem {
	id: SectionId;
	label: string;
	path: string;
	/** The entry in the section map that gives this item its icon, colour and page header. */
	section: SectionKey;
	/** Words the command palette also matches. */
	keywords: readonly string[];
}

export interface NavGroup {
	label: string;
	tone: SectionTone;
	items: readonly NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
	{
		label: "Build",
		tone: "configuration",
		items: [
			{
				id: "overview",
				label: "Overview",
				path: "/overview",
				section: "overview",
				keywords: ["dashboard", "home", "status", "summary", "activity"],
			},
			{
				id: "projects",
				label: "Projects",
				path: "/projects",
				section: "projects",
				keywords: ["services", "apps", "environments"],
			},
			{
				id: "secrets",
				label: "Secrets",
				path: "/secrets",
				section: "secrets",
				keywords: ["passwords", "tokens", "keys", "credentials", "env", "reveal"],
			},
			{
				id: "deployments",
				label: "Deployments",
				path: "/deployments",
				section: "deployments",
				keywords: ["releases", "rollouts", "rollback", "pipeline"],
			},
			{
				id: "templates",
				label: "Templates",
				path: "/templates",
				section: "templates",
				keywords: ["one-click", "catalog", "postgres", "redis"],
			},
		],
	},
	{
		label: "Infrastructure",
		tone: "network",
		items: [
			{
				id: "nodes",
				label: "Servers and Clusters",
				path: "/nodes",
				section: "servers",
				keywords: ["nodes", "docker", "kubernetes", "agents", "enroll"],
			},
			{
				id: "databases",
				label: "Databases",
				path: "/databases",
				section: "databases",
				keywords: ["postgres", "mysql", "redis", "backup", "restore", "s3"],
			},
			{
				id: "backups",
				label: "Backups",
				path: "/backups",
				section: "backups",
				keywords: ["restore", "snapshot", "schedule", "s3", "cron", "destination"],
			},
			{
				id: "docker",
				label: "Docker",
				path: "/docker",
				section: "docker",
				keywords: ["containers", "images", "volumes", "networks", "pods", "disk", "prune"],
			},
			{
				id: "schedules",
				label: "Schedules",
				path: "/schedules",
				section: "schedules",
				keywords: ["cron", "jobs", "commands", "timers", "scheduled"],
			},
		],
	},
	{
		label: "Observe",
		tone: "metrics",
		items: [
			{
				id: "monitoring",
				label: "Monitoring",
				path: "/monitoring",
				section: "monitoring",
				keywords: ["cpu", "memory", "disk", "network", "containers", "metrics", "thresholds"],
			},
			{
				id: "uptime",
				label: "Uptime",
				path: "/uptime",
				section: "uptime",
				keywords: [
					"checks",
					"status page",
					"incident",
					"maintenance",
					"availability",
					"ping",
					"sla",
				],
			},
			{
				id: "requests",
				label: "Requests",
				path: "/requests",
				section: "requests",
				keywords: ["traffic", "access log", "traefik", "status", "latency", "errors", "http"],
			},
			{
				id: "logs",
				label: "Logs",
				path: "/logs",
				section: "logs",
				keywords: ["stdout", "stderr", "search", "tail"],
			},
			{
				id: "audit",
				label: "Audit",
				path: "/audit",
				section: "audit",
				keywords: ["history", "events", "security", "chain"],
			},
			{
				id: "platform-logs",
				label: "Platform logs",
				path: "/platform-logs",
				section: "platform-logs",
				keywords: ["control plane", "api", "errors", "request id", "tail"],
			},
		],
	},
];

/** Sits in the sidebar footer above Settings. */
export const HELP_ITEM: NavItem = {
	id: "help",
	label: "Help",
	path: "/help",
	section: "help",
	keywords: ["guides", "docs", "documentation", "tutorial", "how to", "learn", "support"],
};

export const SETTINGS_ITEM: NavItem = {
	id: "settings",
	label: "Settings",
	path: "/settings",
	section: "settings",
	keywords: ["members", "roles", "registries", "git", "api keys", "organization"],
};

export const ALL_NAV_ITEMS: readonly NavItem[] = [
	...NAV_GROUPS.flatMap((g) => g.items),
	HELP_ITEM,
	SETTINGS_ITEM,
];
