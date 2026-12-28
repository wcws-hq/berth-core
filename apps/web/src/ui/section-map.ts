import {
	Archive,
	ArrowCircleUp,
	ArrowsClockwise,
	ArrowsLeftRight,
	ArrowUUpRight,
	Bell,
	Boat,
	BookOpenText,
	Broadcast,
	Broom,
	Browsers,
	Buildings,
	Certificate,
	ChartLineUp,
	CheckCircle,
	ClockCounterClockwise,
	CloudArrowUp,
	Cpu,
	Cube,
	Database,
	FileText,
	Folders,
	Gauge,
	GearSix,
	GitBranch,
	GitMerge,
	Globe,
	GlobeHemisphereWest,
	HardDrives,
	Heartbeat,
	type Icon,
	IdentificationBadge,
	IdentificationCard,
	Key,
	Lightning,
	ListChecks,
	ListMagnifyingGlass,
	LockKey,
	Package,
	PaintBrush,
	Password,
	PlugsConnected,
	Pulse,
	Robot,
	RocketLaunch,
	Scales,
	ShieldCheck,
	SlidersHorizontal,
	Stack,
	Terminal,
	Timer,
	Tray,
	UploadSimple,
	UserCircle,
	UsersThree,
	WarningOctagon,
	Waveform,
	Wrench,
} from "@phosphor-icons/react";

/**
 * Colour families. Each one is a set of CSS variables in `styles/tokens.css`
 * (`--sec-<tone>`, `-bg`, `-line`, `-fg`) that an element opts into with `data-tone`.
 */
export const SECTION_TONES = [
	"overview",
	"configuration",
	"environment",
	"network",
	"release",
	"logs",
	"metrics",
	"terminal",
	"schedules",
	"backups",
	"security",
	"danger",
	"settings",
	"uptime",
	"help",
] as const;

export type SectionTone = (typeof SECTION_TONES)[number];

/** The panels of a service's configuration. */
export type ConfigSectionKey =
	| "source"
	| "placement"
	| "ports"
	| "publishedPorts"
	| "environment"
	| "resources"
	| "volumes"
	| "configFiles"
	| "domains"
	| "redirects"
	| "basicAuth"
	| "health"
	| "strategy"
	| "scaling"
	| "security"
	| "advanced";

/**
 * Every page section, tab and configuration panel that carries an identity. A key names one place
 * in the console, so a tab and the panel it opens (Environment, Domains) share one entry.
 */
export type SectionKey =
	| ConfigSectionKey
	// service tabs
	| "overview"
	| "configuration"
	| "revisions"
	| "deployments"
	| "logs"
	| "metrics"
	| "terminal"
	| "schedules"
	| "backups"
	| "dataImport"
	// configuration extras that are not part of the spec form
	| "triggers"
	| "danger"
	// project and server tabs
	| "services"
	| "stacks"
	| "secrets"
	| "cleanup"
	// top-level pages
	| "projects"
	| "templates"
	| "servers"
	| "databases"
	| "audit"
	| "platform-logs"
	| "monitoring"
	| "uptime"
	| "requests"
	| "docker"
	| "webServer"
	| "settings"
	| "help"
	// backups tabs
	| "destinations"
	| "encryptionKey"
	// settings sub-pages
	| "organization"
	| "members"
	| "roles"
	| "policy"
	| "apiKeys"
	| "registries"
	| "certificates"
	| "gitProviders"
	| "uploads"
	| "notifications"
	| "account"
	| "dnsProviders"
	| "sso"
	| "branding"
	| "updates";

export interface SectionMeta {
	label: string;
	icon: Icon;
	tone: SectionTone;
	/** One or two sentences, shown under the title of the section. */
	description: string;
}

export const SECTION_META: Readonly<Record<SectionKey, SectionMeta>> = {
	overview: {
		label: "Overview",
		icon: Gauge,
		tone: "overview",
		description: "State, revision and what is running right now.",
	},
	configuration: {
		label: "Configuration",
		icon: SlidersHorizontal,
		tone: "configuration",
		description: "Edit the specification. Saving creates a new revision.",
	},
	environment: {
		label: "Environment",
		icon: ListChecks,
		tone: "environment",
		description:
			"Plain configuration passed to every replica. Visible to anyone who can read this service, so keep passwords and tokens in secrets.",
	},
	domains: {
		label: "Domains",
		icon: Globe,
		tone: "network",
		description:
			"Hostnames the edge proxy routes to this service. Point each DNS record at the node, certificates are requested for HTTPS domains.",
	},
	revisions: {
		label: "Revisions",
		icon: ClockCounterClockwise,
		tone: "release",
		description: "Every saved configuration, immutable, comparable and restorable.",
	},
	deployments: {
		label: "Deployments",
		icon: RocketLaunch,
		tone: "release",
		description: "Build and rollout history of this service, updated live.",
	},
	logs: {
		label: "Logs",
		icon: ListMagnifyingGlass,
		tone: "logs",
		description: "Container output streamed from the node, with search and follow.",
	},
	metrics: {
		label: "Metrics",
		icon: ChartLineUp,
		tone: "metrics",
		description: "CPU, memory and network of the containers, summed over replicas.",
	},
	terminal: {
		label: "Terminal",
		icon: Terminal,
		tone: "terminal",
		description: "An audited interactive shell inside a running container.",
	},
	schedules: {
		label: "Schedules",
		icon: Timer,
		tone: "schedules",
		description: "Commands that run inside this service's container on a timer. Times are UTC.",
	},
	backups: {
		label: "Backups",
		icon: Archive,
		tone: "backups",
		description: "Volume snapshots: back up now, schedule runs, restore any of them.",
	},
	dataImport: {
		label: "Import data",
		icon: CloudArrowUp,
		tone: "backups",
		description:
			"Copy the data of another database server into this database. The copy runs on this database's server.",
	},
	source: {
		label: "Source",
		icon: GitBranch,
		tone: "configuration",
		description:
			"Run a published container image, build one from a Git repository, or build from an archive you upload. Builds run on the node every time you deploy.",
	},
	placement: {
		label: "Placement",
		icon: HardDrives,
		tone: "configuration",
		description:
			"Where the service runs, how many copies, and whether it is reachable from outside.",
	},
	ports: {
		label: "Ports",
		icon: PlugsConnected,
		tone: "network",
		description:
			"The container ports your process listens on. Domains and HTTP or TCP health checks target one of these.",
	},
	publishedPorts: {
		label: "Published ports",
		icon: Broadcast,
		tone: "network",
		description:
			"Expose a container port directly on the node, next to the edge proxy. Meant for TCP and UDP services such as a game server or a database; web traffic belongs on a domain.",
	},
	resources: {
		label: "Resources",
		icon: Cpu,
		tone: "metrics",
		description:
			"Hard limits per replica. A container that exceeds its memory limit is killed, one that exceeds CPU is throttled.",
	},
	volumes: {
		label: "Volumes",
		icon: Database,
		tone: "backups",
		description:
			"Named volumes that survive redeploys. Host paths and the container engine socket cannot be mounted.",
	},
	configFiles: {
		label: "Config files",
		icon: FileText,
		tone: "configuration",
		description:
			"Files placed inside the container at deploy time, for example an nginx.conf or a .properties file. A mount is a directory; every file in it is read-only. Mark a file secret to keep its content in an environment secret.",
	},
	redirects: {
		label: "Redirects",
		icon: ArrowUUpRight,
		tone: "network",
		description:
			"Answer a request with a redirect instead of passing it to the service. Rules are checked before the service's own routes.",
	},
	basicAuth: {
		label: "Basic auth",
		icon: LockKey,
		tone: "network",
		description:
			"Ask visitors for a username and password before any domain of this service answers. Each password is kept as an environment secret and hashed with bcrypt when the service is deployed. Removing a user only removes the reference, the secret stays.",
	},
	health: {
		label: "Health",
		icon: Heartbeat,
		tone: "overview",
		description:
			"Rollouts wait for this check to pass before old replicas stop, and a failing check can trigger an automatic rollback.",
	},
	strategy: {
		label: "Strategy",
		icon: ArrowsClockwise,
		tone: "release",
		description: "How a new revision replaces the running one.",
	},
	scaling: {
		label: "Scaling",
		icon: Gauge,
		tone: "release",
		description:
			"Add replicas when the service is busy, remove them when it is quiet, and optionally let it sleep when nobody uses it.",
	},
	security: {
		label: "Security",
		icon: ShieldCheck,
		tone: "security",
		description:
			"Containers run as a non-root user, cannot gain privileges and start with every Linux capability dropped. Add back only what the process needs.",
	},
	advanced: {
		label: "Advanced",
		icon: Wrench,
		tone: "configuration",
		description:
			"Start command, release command, working directory, user, restart policy, process limits, hostname and extra networks. Most services never need these.",
	},
	triggers: {
		label: "Triggers",
		icon: Lightning,
		tone: "release",
		description:
			"Let pushes and pull requests on the linked repository start deployments. Changes here apply immediately and do not create a revision.",
	},
	danger: {
		label: "Danger zone",
		icon: WarningOctagon,
		tone: "danger",
		description: "Actions that remove the service and cannot be undone.",
	},
	services: {
		label: "Services",
		icon: Cube,
		tone: "overview",
		description: "The workloads of this environment and their live state.",
	},
	stacks: {
		label: "Stacks",
		icon: Stack,
		tone: "network",
		description: "Compose stacks deployed into this environment.",
	},
	secrets: {
		label: "Secrets",
		icon: Key,
		tone: "environment",
		description: "Encrypted values this project's services bind to environment variables.",
	},
	cleanup: {
		label: "Cleanup",
		icon: Broom,
		tone: "schedules",
		description: "Reclaim disk from unused images, stopped containers and build cache.",
	},
	projects: {
		label: "Projects",
		icon: Folders,
		tone: "configuration",
		description: "Products grouped with their environments, services and stacks.",
	},
	templates: {
		label: "Templates",
		icon: Package,
		tone: "metrics",
		description: "One-click apps and databases, ready to deploy into a project.",
	},
	servers: {
		label: "Servers and Clusters",
		icon: HardDrives,
		tone: "network",
		description: "Docker hosts and Kubernetes clusters connected to this control plane.",
	},
	databases: {
		label: "Databases",
		icon: Database,
		tone: "terminal",
		description: "Managed databases, their connections and backups.",
	},
	audit: {
		label: "Audit",
		icon: ShieldCheck,
		tone: "security",
		description: "A hash-chained, append-only record of who did what.",
	},
	"platform-logs": {
		label: "Platform logs",
		icon: Pulse,
		tone: "logs",
		description: "What the control plane itself is doing, streamed live.",
	},
	settings: {
		label: "Settings",
		icon: GearSix,
		tone: "settings",
		description: "Organization, access, integrations and your account.",
	},
	help: {
		label: "Help",
		icon: BookOpenText,
		tone: "help",
		description:
			"Step by step guides for every part of the platform, from the first install to day to day operations.",
	},
	destinations: {
		label: "Destinations",
		icon: CloudArrowUp,
		tone: "network",
		description: "Where backups are stored: a folder on the node or S3-compatible storage.",
	},
	encryptionKey: {
		label: "Encryption key",
		icon: Password,
		tone: "security",
		description: "The key every backup is encrypted with. Without it a backup cannot be restored.",
	},
	organization: {
		label: "Organization",
		icon: Buildings,
		tone: "settings",
		description: "Name and identity of this organization.",
	},
	members: {
		label: "Members",
		icon: UsersThree,
		tone: "configuration",
		description: "People, invitations and their roles.",
	},
	roles: {
		label: "Roles",
		icon: IdentificationBadge,
		tone: "security",
		description: "Built-in roles and custom permission sets.",
	},
	policy: {
		label: "Policy",
		icon: Scales,
		tone: "danger",
		description: "Guardrails every deployment is checked against.",
	},
	apiKeys: {
		label: "API keys",
		icon: Robot,
		tone: "environment",
		description: "Keys for the CLI and automation.",
	},
	registries: {
		label: "Registries",
		icon: Tray,
		tone: "release",
		description: "Private image registries that services pull from and builds push to.",
	},
	certificates: {
		label: "Certificates",
		icon: Certificate,
		tone: "network",
		description: "TLS certificates you upload and serve for your own domains.",
	},
	gitProviders: {
		label: "Git providers",
		icon: GitMerge,
		tone: "terminal",
		description: "Tokens, repositories and webhooks for building from Git.",
	},
	uploads: {
		label: "Uploads",
		icon: UploadSimple,
		tone: "backups",
		description: "Zip and tar.gz archives that services build from.",
	},
	notifications: {
		label: "Notifications",
		icon: Bell,
		tone: "metrics",
		description: "Where alerts go and which events trigger them.",
	},
	account: {
		label: "Account security",
		icon: UserCircle,
		tone: "logs",
		description: "Your profile, two-factor, passkeys and sessions.",
	},
	dnsProviders: {
		label: "DNS providers",
		icon: GlobeHemisphereWest,
		tone: "network",
		description:
			"API credentials that let the edge proxy prove it owns a domain to Let's Encrypt, which is what wildcard certificates need.",
	},
	sso: {
		label: "Single sign-on",
		icon: IdentificationCard,
		tone: "security",
		description:
			"Let people sign in with your OpenID Connect identity provider, map its groups to roles and require it for everyone but owners.",
	},
	branding: {
		label: "Branding",
		icon: PaintBrush,
		tone: "overview",
		description:
			"The name, logo, accent colour and wording people see on the sign-in page and in the console.",
	},
	monitoring: {
		label: "Monitoring",
		icon: Waveform,
		tone: "metrics",
		description:
			"CPU, memory, disk and network of your servers, the busiest containers and the limits your alerts watch.",
	},
	uptime: {
		label: "Uptime",
		icon: CheckCircle,
		tone: "uptime",
		description:
			"Checks that probe your sites and ports on a timer, the incidents and maintenance they raise, and the public status pages that show it.",
	},
	requests: {
		label: "Requests",
		icon: ArrowsLeftRight,
		tone: "network",
		description:
			"Traffic through the edge proxy: volume, errors, latency and the most recent requests. Paths only, never query strings or headers.",
	},
	docker: {
		label: "Docker",
		icon: Boat,
		tone: "configuration",
		description:
			"Containers, images, volumes and networks of your Docker servers, and namespaces and pods of your clusters.",
	},
	webServer: {
		label: "Web server",
		icon: Browsers,
		tone: "settings",
		description:
			"How this control plane is served: address, HTTPS, database, disk, and encrypted platform backups.",
	},
	updates: {
		label: "Updates",
		icon: ArrowCircleUp,
		tone: "release",
		description:
			"Check for a new release, read what changed, and install it. Releases are signed; this server only installs ones that verify against its pinned key.",
	},
};

export const sectionMeta = (id: SectionKey): SectionMeta => SECTION_META[id];

export interface ConfigGroup {
	id: "build" | "networking" | "runtime" | "safety" | "advanced";
	label: string;
	tone: SectionTone;
	sections: readonly ConfigSectionKey[];
}

/** How the configuration sections are grouped in the sidebar, the page and the overview. */
export const CONFIG_GROUPS: readonly ConfigGroup[] = [
	{
		id: "build",
		label: "Build and run",
		tone: "configuration",
		sections: ["source", "placement", "configFiles"],
	},
	{
		id: "networking",
		label: "Networking",
		tone: "network",
		sections: ["ports", "publishedPorts", "domains", "redirects", "basicAuth"],
	},
	{
		id: "runtime",
		label: "Runtime",
		tone: "environment",
		sections: ["environment", "resources", "volumes", "health", "strategy", "scaling"],
	},
	{
		id: "safety",
		label: "Safety",
		tone: "security",
		sections: ["security"],
	},
	{
		id: "advanced",
		label: "Advanced",
		tone: "configuration",
		sections: ["advanced"],
	},
];
