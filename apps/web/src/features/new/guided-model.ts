import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import {
	type DatabaseEngine,
	ENV_KEY_RE,
	type GeneratedHost,
	HOSTNAME_RE,
	type Permission,
	SLUG_RE,
} from "@wcws/shared";
import { defaultLinkEnv } from "@/features/services/database-links";
import type { FieldIssue } from "@/features/services/issues";
import {
	defaultSpecForm,
	newRid,
	type SpecForm,
	suggestServiceName,
} from "@/features/services/spec-form";
import { type EnvIssue, type EnvRow, envIssues, filledEnvRows } from "./env-input";

export type Detection = inferRouterOutputs<AppRouter>["gitProvider"]["inspectRepository"];

export type AppSourceKind = "git" | "image";
export type BuildKind = "dockerfile" | "nixpacks" | "static";

const DEFAULT_PORT = "3000";

export interface RepoChoice {
	/** The connected Git provider; "" for a public repository typed in by URL. */
	providerId: string;
	/** `owner/name`. */
	fullName: string;
	cloneUrl: string;
	defaultBranch: string | null;
}

/** How the app is built. Absent from the draft until the person changes the detected answer. */
export interface BuildChoice {
	kind: BuildKind;
	dockerfilePath: string;
	publishDir: string;
}

export type DatabaseChoice =
	| { kind: "none" }
	/** A database created together with the app. `null` fields follow the automatic value. */
	| { kind: "new"; engine: DatabaseEngine; name: string | null; linkEnv: string | null }
	/** A database that already exists in the environment, linked to the new app. */
	| { kind: "existing"; engine: DatabaseEngine; name: string; linkEnv: string | null };

export type DomainChoice =
	| { mode: "generated" }
	| { mode: "custom"; host: string }
	| { mode: "none" };

/** Everything the person has typed or chosen on the configure page. `null` means "use the automatic value". */
export interface GuidedDraft {
	source: AppSourceKind;
	name: string | null;
	image: string;
	registryId: string;
	repo: RepoChoice | null;
	branch: string | null;
	build: BuildChoice | null;
	port: string | null;
	env: EnvRow[];
	database: DatabaseChoice;
	domain: DomainChoice;
}

export function emptyDraft(source: AppSourceKind): GuidedDraft {
	return {
		source,
		name: null,
		image: "",
		registryId: "",
		repo: null,
		branch: null,
		build: null,
		port: null,
		env: [],
		database: { kind: "none" },
		domain: { mode: "generated" },
	};
}

/* ---------------------------------------------------------------- resolved values */

export function appName(d: GuidedDraft): string {
	if (d.name !== null) return d.name;
	return suggestServiceName({
		sourceType: d.source,
		image: d.image,
		repoUrl: d.repo?.cloneUrl ?? "",
	});
}

export function appBranch(d: GuidedDraft): string {
	return d.branch ?? d.repo?.defaultBranch ?? "main";
}

const DEFAULT_BUILD: BuildChoice = {
	kind: "dockerfile",
	dockerfilePath: "Dockerfile",
	publishDir: ".",
};

/** The build the draft will use: the person's choice, else what was detected, else a Dockerfile. */
export function appBuild(d: GuidedDraft, detection: Detection | undefined): BuildChoice {
	if (d.build) return d.build;
	if (detection?.detected) return { ...DEFAULT_BUILD, kind: detection.build };
	return DEFAULT_BUILD;
}

/** The port the draft will use: typed, else detected, else 3000. */
export function appPort(d: GuidedDraft, detection: Detection | undefined): string {
	if (d.port !== null) return d.port;
	if (d.build === null && detection?.detected && detection.port !== null) {
		return String(detection.port);
	}
	return DEFAULT_PORT;
}

/** Where the port came from, for the hint under the field. */
export function portHint(d: GuidedDraft, detection: Detection | undefined): string {
	if (d.port === null && d.build === null && detection?.detected && detection.port !== null) {
		return detection.kind === "static"
			? "Static sites are served on this port."
			: `Found in your Dockerfile (EXPOSE ${detection.port}).`;
	}
	return "The port your app listens on inside its container. Most web apps use 3000 or 8080.";
}

const KIND_WORDS: Record<string, string> = {
	node: "a Node.js app",
	python: "a Python app",
	go: "a Go app",
	ruby: "a Ruby app",
	php: "a PHP app",
	rust: "a Rust app",
	java: "a Java app",
	static: "a static website",
};

/** One friendly sentence about what was found, shown above the Change link. */
export function buildSentence(
	d: GuidedDraft,
	detection: Detection | undefined,
	opts: { inspecting: boolean },
): string {
	if (d.build) {
		if (d.build.kind === "dockerfile")
			return `Built with the Dockerfile at ${d.build.dockerfilePath}.`;
		if (d.build.kind === "static") return `Served as a static website from ${d.build.publishDir}.`;
		return "Built automatically from your code.";
	}
	if (opts.inspecting) return "Looking at your repository...";
	if (detection?.detected) {
		if (detection.kind === "dockerfile") return "We found a Dockerfile.";
		const what = KIND_WORDS[detection.kind] ?? "an app";
		const framework = detection.framework ? ` (${detection.framework})` : "";
		return detection.kind === "static"
			? "We found a static website."
			: `We found ${what}${framework}. We will build it automatically.`;
	}
	return "We could not tell how to build this, so we will use its Dockerfile. Change this if that is wrong.";
}

export interface ResolvedDatabase {
	engine: DatabaseEngine;
	name: string;
	linkEnv: string;
	existing: boolean;
}

/** `my-shop` and Postgres become `my-shop-db`. Names stay inside the 48 character slug limit. */
export function suggestDatabaseName(app: string): string {
	const base = app.slice(0, 44).replace(/-+$/, "");
	return `${base === "" ? "app" : base}-db`;
}

export function appDatabase(d: GuidedDraft): ResolvedDatabase | null {
	const choice = d.database;
	if (choice.kind === "none") return null;
	return {
		engine: choice.engine,
		name: choice.name ?? suggestDatabaseName(appName(d)),
		linkEnv: choice.linkEnv ?? defaultLinkEnv(choice.engine),
		existing: choice.kind === "existing",
	};
}

/** The new database for an engine, with everything automatic. */
export function newDatabaseChoice(engine: DatabaseEngine): DatabaseChoice {
	return { kind: "new", engine, name: null, linkEnv: null };
}

/** The host the app is served on, or null when there is none. A custom host is lowercased and trimmed. */
export function appHost(d: GuidedDraft, generated: GeneratedHost | null): string | null {
	if (d.domain.mode === "generated") return generated?.host ?? null;
	if (d.domain.mode === "custom") return d.domain.host.trim().toLowerCase() || null;
	return null;
}

/* ---------------------------------------------------------------- the spec form */

export interface GuidedContext {
	nodeId: string;
	detection: Detection | undefined;
	generated: GeneratedHost | null;
}

/**
 * The editable form the advanced editor works on, filled from the guided draft. The guided flow builds its service
 * through exactly this form and `buildSpec`, so what it creates is what the full editor would have created from the
 * same answers, and the hand-off to the full editor loses nothing.
 */
export function buildGuidedForm(d: GuidedDraft, ctx: GuidedContext): SpecForm {
	const base = defaultSpecForm(ctx.nodeId);
	const port = appPort(d, ctx.detection).trim();
	const host = appHost(d, ctx.generated);
	const database = appDatabase(d);
	const rows = filledEnvRows(d.env);
	const build = appBuild(d, ctx.detection);
	const source: Partial<SpecForm> =
		d.source === "image"
			? { sourceType: "image", image: d.image.trim(), registryId: d.registryId }
			: {
					sourceType: "git",
					repoUrl: d.repo?.cloneUrl ?? "",
					ref: appBranch(d).trim(),
					gitProviderId: d.repo?.providerId ?? "",
					buildType: build.kind,
					dockerfilePath: build.dockerfilePath,
					publishDir: build.publishDir,
				};
	return {
		...base,
		...source,
		ports:
			port === ""
				? []
				: [
						{
							rid: newRid(),
							container: port,
							protocol: "tcp",
							publish: false,
							hostPort: "",
							bindAddress: "",
						},
					],
		env: rows
			.filter((r) => !r.secret)
			.map((r) => ({ rid: newRid(), key: r.key.trim(), value: r.value })),
		secretEnv: rows
			.filter((r) => r.secret)
			.map((r) => ({ rid: newRid(), name: r.key.trim(), secretName: "", value: r.value })),
		databaseLinks: database
			? [{ rid: newRid(), env: database.linkEnv.trim(), service: database.name, part: "url" }]
			: [],
		domains: host
			? [
					{
						rid: newRid(),
						host,
						port,
						path: "/",
						https: true,
						certificateId: "",
						dnsProviderId: "",
					},
				]
			: [],
	};
}

/* ---------------------------------------------------------------- checks */

export interface GuidedProblems {
	name?: string;
	image?: string;
	repo?: string;
	branch?: string;
	port?: string;
	domain?: string;
	database?: string;
	linkEnv?: string;
	env: EnvIssue[];
}

const NAME_MESSAGE = "Use lowercase letters, digits and dashes, up to 48 characters.";

/** Plain-language problems of the draft, field by field. Empty means the draft can be deployed. */
export function validateDraft(
	d: GuidedDraft,
	ctx: Pick<GuidedContext, "detection">,
): GuidedProblems {
	const out: GuidedProblems = { env: envIssues(d.env) };
	const name = appName(d);
	if (name === "") out.name = "Give the app a name.";
	else if (!SLUG_RE.test(name)) out.name = NAME_MESSAGE;

	if (d.source === "image") {
		if (d.image.trim() === "") out.image = "Enter an image name, for example nginx:1.27.";
		else if (/\s/.test(d.image.trim())) out.image = "An image name has no spaces.";
	} else {
		if (!d.repo) out.repo = "Pick a repository first.";
		if (appBranch(d).trim() === "") out.branch = "Choose a branch.";
	}

	const port = appPort(d, ctx.detection).trim();
	const portNumber = Number(port);
	if (!/^\d+$/.test(port) || portNumber < 1 || portNumber > 65535) {
		out.port = "Enter a port between 1 and 65535.";
	}

	if (d.domain.mode === "custom") {
		const host = d.domain.host.trim().toLowerCase();
		if (host === "") out.domain = "Enter your domain, for example app.example.com.";
		else if (/^[a-z]+:\/\//.test(host) || host.includes("/")) {
			out.domain = "Enter just the name, without https:// or a path.";
		} else if (!HOSTNAME_RE.test(host) || !host.includes(".")) {
			out.domain = "That does not look like a domain name, for example app.example.com.";
		}
	}

	const database = appDatabase(d);
	if (database) {
		if (!SLUG_RE.test(database.name)) out.database = NAME_MESSAGE;
		const env = database.linkEnv.trim();
		const taken = new Set(filledEnvRows(d.env).map((r) => r.key.trim()));
		if (!ENV_KEY_RE.test(env)) {
			out.linkEnv = "Use letters, digits and underscores, and do not start with a digit.";
		} else if (taken.has(env)) {
			out.linkEnv = `${env} is already one of your variables. Pick another name or remove that variable.`;
		}
	}
	return out;
}

export function hasProblems(p: GuidedProblems): boolean {
	return Object.entries(p).some(([key, value]) =>
		key === "env" ? (value as GuidedProblems["env"]).length > 0 : value !== undefined,
	);
}

export interface MappedIssues {
	problems: Omit<GuidedProblems, "env">;
	/** Messages that belong to no single field, for the alert above the Deploy button. */
	general: string[];
}

/** Puts the issues of the form builder or the API onto the guided form's fields; the rest become general messages. */
export function mapIssues(issues: readonly FieldIssue[]): MappedIssues {
	const problems: MappedIssues["problems"] = {};
	const general: string[] = [];
	for (const { path, message } of issues) {
		if (path === "name") problems.name ??= message;
		else if (path === "source.image") problems.image ??= message;
		else if (path === "source.repoUrl") problems.repo ??= message;
		else if (path === "source.ref") problems.branch ??= message;
		else if (path === "ports" || path.startsWith("ports.")) problems.port ??= message;
		else if (path === "domains" || path.startsWith("domains.")) problems.domain ??= message;
		else if (/^databaseLinks\.\d+\.service$/.test(path)) problems.database ??= message;
		else if (/^databaseLinks\.\d+\.env$/.test(path)) problems.linkEnv ??= message;
		else if (!general.includes(message)) general.push(message);
	}
	return { problems, general };
}

/* ---------------------------------------------------------------- permissions */

const PERMISSION_WORDS: Partial<Record<Permission, string>> = {
	"project:create": "create projects",
	"environment:create": "create environments",
	"service:create": "create apps and databases",
	"service:deploy": "deploy",
	"secret:create": "store secrets",
	"node:read": "see your servers",
};

export interface TargetPlan {
	/** The project does not exist yet and is created with its first environment. */
	newProject: boolean;
	/** The project exists but has no environment yet. */
	newEnvironment: boolean;
}

/** Every permission the draft needs, so a missing one is named before anything is created. */
export function requiredPermissions(d: GuidedDraft, plan: TargetPlan): Permission[] {
	const needed = new Set<Permission>(["service:create", "service:deploy", "node:read"]);
	if (plan.newProject) {
		needed.add("project:create");
		needed.add("environment:create");
	}
	if (plan.newEnvironment) needed.add("environment:create");
	if (d.env.some((r) => r.secret && filledEnvRows([r]).length > 0)) needed.add("secret:create");
	if (d.database.kind === "new") needed.add("secret:create");
	return [...needed];
}

/** A sentence naming what the caller cannot do, or null when nothing is missing. */
export function missingPermissionMessage(
	needed: readonly Permission[],
	can: (permission: Permission) => boolean,
): string | null {
	const missing = needed.filter((p) => !can(p));
	if (missing.length === 0) return null;
	const words = missing.map((p) => PERMISSION_WORDS[p] ?? p);
	const list =
		words.length === 1
			? (words[0] ?? "")
			: `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
	return `You do not have permission to ${list}. Ask an organization admin to add ${missing.join(", ")} to your role.`;
}

/** A database for the standalone flow and the success page: the engines in the order of the segmented control. */
export const DATABASE_ENGINES: readonly DatabaseEngine[] = [
	"postgres",
	"mysql",
	"mariadb",
	"mongo",
	"redis",
];
