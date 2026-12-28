import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import type { DeploymentStatus } from "@wcws/shared";

type Outputs = inferRouterOutputs<AppRouter>["compose"];
export type ComposePreview = Outputs["preview"];
export type ComposeIssue = ComposePreview["issues"][number];
export type ComposeEnvRef = ComposePreview["envRefs"][number];
export type StackDetail = Outputs["get"];
export type StackDiff = Outputs["diff"];
export type StackChange = StackDiff["changes"][number];

export const MAX_YAML_BYTES = 256 * 1024;
export const MAX_ENV_BYTES = 64 * 1024;

export const newComposePath = (projectId: string, environmentId?: string): string =>
	`/projects/${projectId}/compose/new${environmentId ? `?env=${environmentId}` : ""}`;
export const stackPath = (projectId: string, stackId: string): string =>
	`/projects/${projectId}/compose/${stackId}`;

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** Same rule as the server (`slugFromName`), so the name prefix can be shown before anything is sent. */
export function stackSlug(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/, "");
	return slug === "" ? "stack" : slug;
}

export interface ComposeDraft {
	name: string;
	environmentId: string;
	nodeId: string;
	sourceKind: "paste" | "git";
	yaml: string;
	gitProviderId: string;
	repoUrl: string;
	ref: string;
	composePath: string;
	envText: string;
	/** Prefix service names with the stack name (default) so two stacks never collide in one environment. */
	prefixNames: boolean;
}

export const EMPTY_DRAFT: ComposeDraft = {
	name: "",
	environmentId: "",
	nodeId: "",
	sourceKind: "paste",
	yaml: "",
	gitProviderId: "",
	repoUrl: "",
	ref: "main",
	composePath: "docker-compose.yml",
	envText: "",
	prefixNames: true,
};

export type DraftErrors = Partial<Record<keyof ComposeDraft | "", string>>;

const GIT_REF = /^[A-Za-z0-9_][A-Za-z0-9._/@+-]*$/;
const COMPOSE_PATH = /^[A-Za-z0-9_.@+~ /-]+$/;

function isHttps(url: string): boolean {
	try {
		const u = new URL(url);
		return u.protocol === "https:" && u.username === "" && u.password === "";
	} catch {
		return false;
	}
}

/** Everything the server would reject at the boundary, so the form can say it before a round trip. */
export function validateDraft(d: ComposeDraft): DraftErrors {
	const e: DraftErrors = {};
	if (d.name.trim() === "") e.name = "Give the stack a name.";
	else if (d.name.trim().length > 80) e.name = "At most 80 characters.";
	if (d.environmentId === "") e.environmentId = "Pick an environment.";
	if (d.nodeId === "") e.nodeId = "Pick where it runs.";
	if (d.sourceKind === "paste") {
		if (d.yaml.trim() === "") e.yaml = "Paste a docker-compose file.";
		else if (byteLength(d.yaml) > MAX_YAML_BYTES) e.yaml = "The file is larger than 256 KiB.";
	} else {
		if (d.gitProviderId === "") e.gitProviderId = "Pick a git provider.";
		if (!isHttps(d.repoUrl.trim())) e.repoUrl = "Enter the https URL of the repository.";
		const ref = d.ref.trim();
		if (ref === "" || !GIT_REF.test(ref) || ref.includes("..") || ref.endsWith("/")) {
			e.ref = "A branch, tag or commit.";
		}
		const path = d.composePath.trim();
		if (
			path === "" ||
			!COMPOSE_PATH.test(path) ||
			path.startsWith("/") ||
			path.split("/").some((s) => s === "" || s === "." || s === "..")
		) {
			e.composePath = "A relative path inside the repository.";
		}
	}
	if (byteLength(d.envText) > MAX_ENV_BYTES) e.envText = "The environment is larger than 64 KiB.";
	return e;
}

export type PreviewRequest = {
	environmentId: string;
	name: string;
	nodeId: string;
	source:
		| { kind: "paste"; yaml: string }
		| { kind: "git"; gitProviderId: string; repoUrl: string; ref: string; composePath: string };
	envText: string;
	/** Only sent when the default (stack name) is switched off. */
	namePrefix?: null;
};

export function buildPreviewRequest(d: ComposeDraft): PreviewRequest {
	return {
		environmentId: d.environmentId,
		name: d.name.trim(),
		nodeId: d.nodeId,
		source:
			d.sourceKind === "paste"
				? { kind: "paste", yaml: d.yaml }
				: {
						kind: "git",
						gitProviderId: d.gitProviderId,
						repoUrl: d.repoUrl.trim(),
						ref: d.ref.trim(),
						composePath: d.composePath.trim(),
					},
		envText: d.envText,
		...(d.prefixNames ? {} : { namePrefix: null }),
	};
}

/** Identifies what a preview was computed from, so an edit after previewing makes it stale. */
export const draftSignature = (d: ComposeDraft): string => JSON.stringify(buildPreviewRequest(d));

export interface GroupedIssues {
	errors: ComposeIssue[];
	warnings: ComposeIssue[];
}

export const splitIssues = (issues: readonly ComposeIssue[]): GroupedIssues => ({
	errors: issues.filter((i) => i.severity === "error"),
	warnings: issues.filter((i) => i.severity === "warning"),
});

/** `service` -> issues; document-level issues are under the empty key. */
export function issuesByService(issues: readonly ComposeIssue[]): Map<string, ComposeIssue[]> {
	const out = new Map<string, ComposeIssue[]>();
	for (const issue of issues) {
		const key = issue.service ?? "";
		out.set(key, [...(out.get(key) ?? []), issue]);
	}
	return out;
}

/** Variables the file needs that the environment does not define and that have no default. */
export const missingVariables = (refs: readonly ComposeEnvRef[]): ComposeEnvRef[] =>
	refs.filter((r) => !r.defined && !r.hasDefault);

export interface PreviewSummary {
	services: number;
	built: number;
	images: number;
	secrets: number;
	errors: number;
	warnings: number;
	missing: number;
	/** Nothing blocks creating the stack. */
	creatable: boolean;
}

export function summarizePreview(p: ComposePreview): PreviewSummary {
	const { errors, warnings } = splitIssues(p.issues);
	const built = p.services.filter((s) => s.built).length;
	return {
		services: p.services.length,
		built,
		images: p.services.length - built,
		secrets: p.secretNames.length,
		errors: errors.length,
		warnings: warnings.length,
		missing: missingVariables(p.envRefs).length,
		creatable: p.ok && !p.slugTaken && p.nameConflicts.length === 0,
	};
}

/** The reasons a preview that parsed cleanly still cannot be created. */
export function creationBlockers(p: ComposePreview): string[] {
	const out: string[] = [];
	if (p.slugTaken) out.push(`A stack named "${p.slug}" already exists in this environment.`);
	if (p.nameConflicts.length > 0) {
		out.push(
			`These services already exist in the environment: ${p.nameConflicts.join(", ")}. Change the stack name or the name prefix.`,
		);
	}
	return out;
}

export interface ServiceFacts {
	name: string;
	composeName: string;
	built: boolean;
	/** `nginx:1.27` or `repo (api/Dockerfile)`. */
	origin: string;
	ports: string;
	volumes: string;
	health: string;
	dependsOn: readonly string[];
}

/** One-line facts for a service of a plan; the full spec stays available on the row. */
export function serviceFacts(s: ComposePreview["services"][number]): ServiceFacts {
	const { source } = s.spec;
	const origin =
		source.type === "image"
			? source.image
			: `${source.rootDir === "." ? "" : `${source.rootDir}/`}${source.build.type === "dockerfile" ? source.build.dockerfilePath : source.build.type}${source.build.type === "dockerfile" && source.build.target ? ` · target ${source.build.target}` : ""}`;
	return {
		name: s.name,
		composeName: s.composeName,
		built: s.built,
		origin,
		ports: s.spec.ports.map((p) => `${p.container}/${p.protocol}`).join(", ") || "none",
		volumes: s.spec.volumes.map((v) => `${v.name} → ${v.mountPath}`).join(", ") || "none",
		health: s.spec.health ? s.spec.health.type : "none",
		dependsOn: s.dependsOn,
	};
}

/* ------------------------------------------------------------ line diff */

export type DiffLine = { kind: "same" | "add" | "remove"; text: string };

/** Diffing two files of this many lines is O(n*m): beyond it the page shows the change list only. */
export const MAX_DIFF_LINES = 1500;

/** Line diff of two texts by longest common subsequence; null when either side is too large to diff here. */
export function lineDiff(before: string, after: string): DiffLine[] | null {
	const a = before === "" ? [] : before.split("\n");
	const b = after === "" ? [] : after.split("\n");
	if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
	const rows = a.length + 1;
	const cols = b.length + 1;
	const table = new Uint16Array(rows * cols);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			table[i * cols + j] =
				a[i] === b[j]
					? (table[(i + 1) * cols + j + 1] ?? 0) + 1
					: Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ kind: "same", text: a[i] ?? "" });
			i++;
			j++;
		} else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
			out.push({ kind: "remove", text: a[i] ?? "" });
			i++;
		} else {
			out.push({ kind: "add", text: b[j] ?? "" });
			j++;
		}
	}
	for (; i < a.length; i++) out.push({ kind: "remove", text: a[i] ?? "" });
	for (; j < b.length; j++) out.push({ kind: "add", text: b[j] ?? "" });
	return out;
}

export const diffStats = (lines: readonly DiffLine[]): { added: number; removed: number } => ({
	added: lines.filter((l) => l.kind === "add").length,
	removed: lines.filter((l) => l.kind === "remove").length,
});

/* --------------------------------------------------------- change lists */

export const CHANGE_LABEL: Record<StackChange["kind"], string> = {
	create: "New",
	update: "Changed",
	unchanged: "Unchanged",
	remove: "Not in the file",
};

export const CHANGE_TONE: Record<StackChange["kind"], "success" | "info" | "neutral" | "warn"> = {
	create: "success",
	update: "info",
	unchanged: "neutral",
	remove: "warn",
};

export interface ChangeCounts {
	create: number;
	update: number;
	unchanged: number;
	remove: number;
}

export function countChanges(changes: readonly StackChange[]): ChangeCounts {
	const counts: ChangeCounts = { create: 0, update: 0, unchanged: 0, remove: 0 };
	for (const c of changes) counts[c.kind]++;
	return counts;
}

/** Whether applying would change anything at all (specs, secrets or the file itself). */
export function hasPendingChanges(diff: StackDiff): boolean {
	const counts = countChanges(diff.changes);
	return (
		counts.create + counts.update + counts.remove > 0 ||
		diff.secrets.create.length + diff.secrets.update.length + diff.secrets.remove.length > 0 ||
		diff.yaml !== diff.previousYaml
	);
}

/* ------------------------------------------------------ service status */

type Tone = "success" | "info" | "neutral" | "warn" | "danger" | "accent";

export function deploymentTone(status: DeploymentStatus | null): Tone {
	switch (status) {
		case "succeeded":
			return "success";
		case "failed":
		case "rolled_back":
			return "danger";
		case "cancelled":
			return "warn";
		case null:
			return "neutral";
		default:
			return "accent";
	}
}

export function deploymentLabel(status: DeploymentStatus | null): string {
	if (status === null) return "Not deployed";
	return status === "rolled_back"
		? "Rolled back"
		: status.charAt(0).toUpperCase() + status.slice(1);
}

/** The message for a git ref the server would reject, or null when it is fine. */
export function gitRefError(ref: string): string | null {
	const r = ref.trim();
	return r === "" || !GIT_REF.test(r) || r.includes("..") || r.endsWith("/")
		? "A branch, tag or commit."
		: null;
}

/** The message for a compose path the server would reject, or null when it is fine. */
export function composePathError(path: string): string | null {
	const p = path.trim();
	return p === "" ||
		!COMPOSE_PATH.test(p) ||
		p.startsWith("/") ||
		p.split("/").some((s) => s === "" || s === "." || s === "..")
		? "A relative path inside the repository."
		: null;
}
