import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import {
	DEPLOYMENT_TERMINAL,
	type DeploymentStatus,
	DeploymentStatusSchema,
	type Permission,
} from "@wcws/shared";
import { apiFieldErrors } from "@/features/services/issues";
import type { PlannedService, QueuedState } from "@/features/templates/progress-model";
import type { ApiErrorInfo } from "@/lib/trpc";
import {
	byteLength,
	composePathError,
	type DiffLine,
	gitRefError,
	hasPendingChanges,
	MAX_ENV_BYTES,
	MAX_YAML_BYTES,
	type StackDetail,
	type StackDiff,
	splitIssues,
} from "./compose-model";

export type StackRedeployResult = inferRouterOutputs<AppRouter>["compose"]["redeploy"];
type SecretChanges = StackDiff["secrets"];

/** What the compose API shows in place of a credential value. Saving it back keeps the stored value. */
export const MASK = "********";

/** How often the page reloads while a service of the stack is still rolling out. */
const POLL_MS = 5000;

/* ------------------------------------------------------------ permissions */

export interface StackAbilities {
	/** Edit the stack environment or its source. */
	update: boolean;
	/** Redeploy every service (the API wants `service:update` and `service:deploy`). */
	redeploy: boolean;
	/** Start a rollout as part of an edit. */
	deploy: boolean;
	/** Take services that left the file off their nodes, and delete the stack. */
	remove: boolean;
	secretCreate: boolean;
	secretUpdate: boolean;
}

export function stackAbilities(can: (permission: Permission) => boolean): StackAbilities {
	return {
		update: can("service:update"),
		redeploy: can("service:update") && can("service:deploy"),
		deploy: can("service:deploy"),
		remove: can("service:delete"),
		secretCreate: can("secret:create"),
		secretUpdate: can("secret:update"),
	};
}

/** Why a button is unavailable, for its tooltip; null when the caller may use it. */
export function whyDisabled(
	abilities: StackAbilities,
	action: "update" | "redeploy" | "remove",
): string | null {
	if (abilities[action]) return null;
	switch (action) {
		case "update":
			return "You need permission to update services.";
		case "redeploy":
			return "You need permission to update and deploy services.";
		case "remove":
			return "You need permission to delete services.";
	}
}

/* -------------------------------------------------------------- polling */

type ServiceRow = Pick<StackDetail["services"][number], "latestDeployment">;
type LatestDeployment = StackDetail["services"][number]["latestDeployment"];

/** The newest deployment's status, or null when the service was never deployed (or the value is unknown). */
export function latestStatus(latest: LatestDeployment): DeploymentStatus | null {
	const parsed = DeploymentStatusSchema.safeParse(latest?.status);
	return parsed.success ? parsed.data : null;
}

/** When the newest deployment finished, or was queued while it is still running. */
export const latestActivity = (latest: LatestDeployment): string | null =>
	latest ? (latest.finishedAt ?? latest.queuedAt ?? null) : null;

/** A service whose newest deployment is still moving (queued, building, starting and so on). */
function isRollingOut(s: ServiceRow): boolean {
	const status = latestStatus(s.latestDeployment);
	return status !== null && !DEPLOYMENT_TERMINAL.includes(status);
}

/** Poll every few seconds while anything is moving or a rollout started here is still on screen. */
export function pollInterval(
	services: readonly ServiceRow[] | undefined,
	rolloutOpen: boolean,
): number | false {
	if (rolloutOpen) return POLL_MS;
	return services?.some(isRollingOut) ? POLL_MS : false;
}

/* --------------------------------------------------------------- source */

export type SourceDetail = Pick<StackDetail, "sourceKind" | "git" | "yaml">;

/** What the edit dialog holds. For a git stack only the ref and the path are editable. */
export interface SourceDraft {
	yaml: string;
	ref: string;
	composePath: string;
}

export const draftFromStack = (stack: SourceDetail): SourceDraft => ({
	yaml: stack.yaml,
	ref: stack.git?.ref ?? "",
	composePath: stack.git?.composePath ?? "",
});

/** The `source` of compose.diff and compose.redeploy. */
export type SourceUpdate = { yaml?: string; ref?: string; composePath?: string };

export function sourceUpdate(stack: SourceDetail, draft: SourceDraft): SourceUpdate {
	return stack.sourceKind === "paste"
		? { yaml: draft.yaml }
		: { ref: draft.ref.trim(), composePath: draft.composePath.trim() };
}

export type SourceErrors = Partial<Record<"yaml" | "ref" | "composePath", string>>;

export function validateSourceDraft(stack: SourceDetail, draft: SourceDraft): SourceErrors {
	const e: SourceErrors = {};
	if (stack.sourceKind === "paste") {
		if (draft.yaml.trim() === "") e.yaml = "The compose file cannot be empty.";
		else if (byteLength(draft.yaml) > MAX_YAML_BYTES) e.yaml = "The file is larger than 256 KiB.";
		return e;
	}
	const ref = gitRefError(draft.ref);
	if (ref) e.ref = ref;
	const path = composePathError(draft.composePath);
	if (path) e.composePath = path;
	return e;
}

/** Identifies what a preview was computed from, so any later edit makes it stale. */
export const previewSignature = (id: string, source: SourceUpdate): string =>
	JSON.stringify({ id, source });

/** True when there is no preview, or it was computed from something other than the current edit. */
export const isPreviewStale = (previewed: string | null, current: string): boolean =>
	previewed === null || previewed !== current;

/** Whether the dialog has anything to preview that differs from what is stored. */
export function sourceChanged(stack: SourceDetail, draft: SourceDraft): boolean {
	return stack.sourceKind === "paste"
		? draft.yaml !== stack.yaml
		: draft.ref.trim() !== (stack.git?.ref ?? "") ||
				draft.composePath.trim() !== (stack.git?.composePath ?? "");
}

/** `github.com/acme/shop` for the repository URL of a git source. */
const repoLabel = (repoUrl: string): string =>
	repoUrl.replace(/^https?:\/\//, "").replace(/\.git$/, "");

export interface SourceFact {
	label: string;
	value: string;
}

export function sourceFacts(stack: Pick<StackDetail, "sourceKind" | "git">): SourceFact[] {
	if (stack.sourceKind === "paste" || !stack.git)
		return [{ label: "Source", value: "Pasted file" }];
	return [
		{ label: "Repository", value: repoLabel(stack.git.repoUrl) },
		{ label: "Ref", value: stack.git.ref },
		{ label: "File", value: stack.git.composePath },
	];
}

/** One line for the page header. */
export const sourceSentence = (stack: Pick<StackDetail, "sourceKind" | "git">): string =>
	stack.sourceKind === "paste" || !stack.git
		? "Pasted compose file"
		: `${repoLabel(stack.git.repoUrl)} at ${stack.git.ref}, ${stack.git.composePath}`;

/* ---------------------------------------------------------- environment */

export const envTooLarge = (text: string): boolean => byteLength(text) > MAX_ENV_BYTES;

/** Lines whose value is still the mask: they keep the stored credential on save. */
export function maskedLines(text: string): number {
	return text.split("\n").filter((line) => {
		const eq = line.indexOf("=");
		return eq > 0 && !line.trimStart().startsWith("#") && line.slice(eq + 1).trim() === MASK;
	}).length;
}

/* ----------------------------------------------------------------- apply */

export interface ApplyOptions {
	/** Remove services that are no longer in the file. */
	prune: boolean;
	/** Start a rollout once the changes are stored. */
	deploy: boolean;
}

/**
 * Everything that stops Apply for this preview and these options. Empty means the API may be called
 * (it still has the last word).
 */
export function applyBlockers(
	diff: StackDiff,
	options: ApplyOptions,
	abilities: StackAbilities,
): string[] {
	const out: string[] = [];
	if (!abilities.update) out.push("You do not have permission to update services.");
	const { errors } = splitIssues(diff.issues);
	if (!diff.ok || errors.length > 0) {
		const n = errors.length;
		out.push(
			n > 0
				? `The file has ${n} ${n === 1 ? "error" : "errors"}. Fix ${n === 1 ? "it" : "them"} before applying.`
				: "The file cannot be applied as it is.",
		);
	}
	if (diff.nameConflicts.length > 0) {
		out.push(
			`These names are already used by other services in this environment: ${joinNames(diff.nameConflicts)}.`,
		);
	}
	if (options.deploy && !abilities.deploy) {
		out.push("Deploying needs permission to deploy services. Turn off Deploy after applying.");
	}
	if (options.prune && !abilities.remove) {
		out.push("Removing services needs permission to delete services.");
	}
	if (diff.secrets.create.length > 0 && !abilities.secretCreate) {
		out.push("Creating the secrets this change needs requires permission to create secrets.");
	}
	if (diff.secrets.update.length > 0 && !abilities.secretUpdate) {
		out.push("Updating the secrets this change needs requires permission to update secrets.");
	}
	if (out.length === 0 && !options.deploy && !hasPendingChanges(diff)) {
		out.push("Nothing would change. Turn on Deploy after applying to roll the services out again.");
	}
	return out;
}

export interface RedeployRequest {
	id: string;
	source: SourceUpdate;
	prune: boolean;
	deploy: boolean;
}

export const applyRequest = (
	id: string,
	source: SourceUpdate,
	options: ApplyOptions,
): RedeployRequest => ({ id, source, prune: options.prune, deploy: options.deploy });

/** Services the file no longer names: Apply can take them off the nodes when asked to. */
export const removableNames = (diff: StackDiff): string[] =>
	diff.changes.filter((c) => c.kind === "remove").map((c) => c.name);

/* ------------------------------------------------------------- sentences */

const NAME_LIMIT = 4;

/** `a`, `a and b`, `a, b and c`, then `a, b, c, d and 3 more`. */
export function joinNames(names: readonly string[]): string {
	if (names.length <= 1) return names.join("");
	if (names.length <= NAME_LIMIT) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	const rest = names.length - NAME_LIMIT;
	return `${names.slice(0, NAME_LIMIT).join(", ")} and ${rest} more`;
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** What would happen to environment secrets, names only. */
export function secretChangeSentences(s: SecretChanges): string[] {
	const out: string[] = [];
	if (s.create.length > 0) {
		out.push(`${count(s.create.length, "secret")} will be created: ${joinNames(s.create)}.`);
	}
	if (s.update.length > 0) {
		out.push(`${count(s.update.length, "secret")} will get a new value: ${joinNames(s.update)}.`);
	}
	if (s.remove.length > 0) {
		out.push(
			`${count(s.remove.length, "secret")} will be deleted because the stack no longer needs ${s.remove.length === 1 ? "it" : "them"}: ${joinNames(s.remove)}.`,
		);
	}
	return out;
}

/** The outcome of an Apply or a Save, one sentence per thing that happened. */
export function resultSentences(result: StackRedeployResult): string[] {
	const out: string[] = [];
	const names = (kind: StackRedeployResult["changes"][number]["kind"]) =>
		result.changes.filter((c) => c.kind === kind).map((c) => c.name);
	const created = names("create");
	const updated = names("update");
	if (created.length > 0)
		out.push(`Created ${count(created.length, "service")}: ${joinNames(created)}.`);
	if (updated.length > 0)
		out.push(`Updated ${count(updated.length, "service")}: ${joinNames(updated)}.`);
	if (created.length === 0 && updated.length === 0) out.push("No service changed.");
	out.push(...secretResultSentences(result.secrets));
	if (result.pruned.length > 0) {
		out.push(
			`Removed ${count(result.pruned.length, "service")} from the nodes: ${joinNames(result.pruned)}. Their volumes were kept.`,
		);
	}
	for (const f of result.pruneFailures) out.push(`Could not remove ${f.name}: ${f.message}`);
	if (result.removedFromFile.length > 0) {
		out.push(
			`${joinNames(result.removedFromFile)} ${result.removedFromFile.length === 1 ? "is" : "are"} no longer in the file and ${result.removedFromFile.length === 1 ? "is" : "are"} still running.`,
		);
	}
	if (result.deployments.length === 0) out.push("Nothing was deployed.");
	return out;
}

function secretResultSentences(s: SecretChanges): string[] {
	const out: string[] = [];
	if (s.create.length > 0) {
		out.push(`Created ${count(s.create.length, "secret")}: ${joinNames(s.create)}.`);
	}
	if (s.update.length > 0) {
		out.push(`Gave ${count(s.update.length, "secret")} a new value: ${joinNames(s.update)}.`);
	}
	if (s.remove.length > 0) {
		out.push(`Deleted ${count(s.remove.length, "secret")}: ${joinNames(s.remove)}.`);
	}
	return out;
}

/** A one-line headline for the toast after saving or applying. */
export function resultHeadline(result: StackRedeployResult): string {
	const deploying = result.deployments.length > 0;
	const changed = result.changes.filter((c) => c.kind === "create" || c.kind === "update").length;
	if (deploying) return "Changes saved, rolling out";
	return changed > 0 ? "Changes saved" : "Nothing needed saving";
}

/**
 * The services a rollout covers: those the server queued (or will queue once their dependencies are
 * healthy). Services that stayed behind because they left the file are not part of it.
 */
export function plannedServices(
	services: readonly { id: string; name: string }[],
	queued: readonly QueuedState[],
	dependsOn: ReadonlyMap<string, readonly string[]>,
): PlannedService[] {
	const ids = new Set(queued.map((q) => q.serviceId));
	return services
		.filter((s) => ids.has(s.id))
		.map((s) => ({ id: s.id, name: s.name, dependsOn: dependsOn.get(s.name) ?? [] }));
}

/** `service name -> names it waits for`, from the services of a plan or a diff. */
export const dependencyMap = (
	services: readonly { name: string; dependsOn: readonly string[] }[],
): Map<string, readonly string[]> => new Map(services.map((s) => [s.name, s.dependsOn]));

/* ---------------------------------------------------------------- delete */

export interface DeleteOptions {
	purgeVolumes: boolean;
	force: boolean;
}

export const DEFAULT_DELETE: DeleteOptions = { purgeVolumes: false, force: false };

export function deleteSentence(serviceCount: number, options: DeleteOptions): string {
	const base =
		serviceCount === 0
			? "The stack has no services left. Only its record is removed."
			: `Every service of this stack (${serviceCount}) is stopped, taken off its node and deleted.`;
	return `${base} ${
		options.purgeVolumes
			? "The data in their volumes is deleted too."
			: "The data in their volumes is kept on the nodes."
	}`;
}

/* ---------------------------------------------------------------- errors */

export type ErrorContext = "env" | "apply" | "delete" | "preview";

/** A message for a failed call; permission failures say which kind of permission matters. */
export function friendlyError(info: ApiErrorInfo, context: ErrorContext): string {
	if (info.code === "FORBIDDEN") {
		switch (context) {
			case "env":
				return "Your role cannot save this. Changing the environment needs permission to update services, and changing credentials also needs permission to create and update secrets.";
			case "apply":
				return "Your role cannot apply this. It needs permission to update services, plus permission to deploy services, delete services or write secrets for the options and changes you picked.";
			case "delete":
				return "Your role cannot delete this stack. It needs permission to delete services.";
			case "preview":
				return "Your role cannot preview changes. It needs permission to update services.";
		}
	}
	return info.message;
}

/** Field errors for a failed call, keyed by input path (`envText`, `source.yaml`); "" is form-wide. */
export function failureMessages(info: ApiErrorInfo, context: ErrorContext): Record<string, string> {
	if (info.code === "FORBIDDEN") return { "": friendlyError(info, context) };
	return apiFieldErrors(info);
}

/* ------------------------------------------------------------ diff hunks */

export type HunkRow =
	| { id: number; kind: DiffLine["kind"]; text: string }
	| { id: number; kind: "gap"; hidden: number };

/** The changed lines of a line diff with `context` unchanged lines around them; the rest becomes gaps. */
export function diffHunks(lines: readonly DiffLine[], context = 2): HunkRow[] {
	const keep = new Array<boolean>(lines.length).fill(false);
	lines.forEach((line, i) => {
		if (line.kind === "same") return;
		for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) {
			keep[j] = true;
		}
	});
	const rows: HunkRow[] = [];
	let hidden = 0;
	lines.forEach((line, i) => {
		if (keep[i]) {
			if (hidden > 0) rows.push({ id: rows.length, kind: "gap", hidden });
			hidden = 0;
			rows.push({ id: rows.length, kind: line.kind, text: line.text });
		} else hidden++;
	});
	if (hidden > 0) rows.push({ id: rows.length, kind: "gap", hidden });
	return rows;
}
