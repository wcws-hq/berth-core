import type { Permission } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import type { ApiErrorInfo } from "@/lib/trpc";
import type { DiffLine, StackDetail, StackDiff } from "./compose-model";
import {
	type ApplyOptions,
	applyBlockers,
	applyRequest,
	deleteSentence,
	dependencyMap,
	diffHunks,
	draftFromStack,
	failureMessages,
	friendlyError,
	isPreviewStale,
	joinNames,
	MASK,
	maskedLines,
	plannedServices,
	pollInterval,
	previewSignature,
	removableNames,
	resultHeadline,
	resultSentences,
	type StackAbilities,
	type StackRedeployResult,
	secretChangeSentences,
	sourceChanged,
	sourceFacts,
	sourceSentence,
	sourceUpdate,
	stackAbilities,
	validateSourceDraft,
	whyDisabled,
} from "./stack-model";

const caller = (...granted: Permission[]) => stackAbilities((p) => granted.includes(p));
const everything = (): StackAbilities =>
	caller("service:update", "service:deploy", "service:delete", "secret:create", "secret:update");

const paste: Pick<StackDetail, "sourceKind" | "git" | "yaml"> = {
	sourceKind: "paste",
	git: null,
	yaml: "services:\n  web:\n    image: nginx\n",
};
const git: Pick<StackDetail, "sourceKind" | "git" | "yaml"> = {
	sourceKind: "git",
	git: {
		gitProviderId: "gpr_1",
		repoUrl: "https://github.com/acme/shop.git",
		ref: "main",
		composePath: "deploy/compose.yml",
	},
	yaml: "services: {}\n",
};

const diff = (over: Partial<StackDiff> = {}): StackDiff =>
	({
		sourceKind: "paste",
		yaml: paste.yaml,
		previousYaml: paste.yaml,
		changes: [],
		secrets: { create: [], update: [], remove: [] },
		nameConflicts: [],
		ok: true,
		issues: [],
		notes: [],
		envRefs: [],
		services: [],
		dependencyOrder: [],
		secretNames: [],
		...over,
	}) as StackDiff;

const options = (over: Partial<ApplyOptions> = {}): ApplyOptions => ({
	prune: false,
	deploy: true,
	...over,
});

describe("stackAbilities", () => {
	it("derives each action from the permissions that gate it", () => {
		expect(caller("service:update")).toMatchObject({
			update: true,
			redeploy: false,
			deploy: false,
			remove: false,
		});
		expect(caller("service:update", "service:deploy").redeploy).toBe(true);
		expect(caller("service:deploy").redeploy).toBe(false);
		expect(caller("service:delete").remove).toBe(true);
		expect(caller("secret:create")).toMatchObject({ secretCreate: true, secretUpdate: false });
	});

	it("explains what is missing", () => {
		expect(whyDisabled(everything(), "redeploy")).toBeNull();
		expect(whyDisabled(caller(), "update")).toMatch(/update/);
		expect(whyDisabled(caller("service:update"), "redeploy")).toMatch(/deploy/);
		expect(whyDisabled(caller(), "remove")).toMatch(/delete/);
	});
});

describe("pollInterval", () => {
	const row = (status: "succeeded" | "building" | "queued" | "failed" | null) => ({
		latestDeployment: status
			? { id: "d", status, error: null, queuedAt: "2026-01-01T00:00:00Z", finishedAt: null }
			: null,
	});

	it("polls while a deployment is moving", () => {
		expect(pollInterval([row("succeeded"), row("building")], false)).toBe(5000);
		expect(pollInterval([row("queued")], false)).toBe(5000);
	});

	it("stops when everything is settled or nothing was ever deployed", () => {
		expect(pollInterval([row("succeeded"), row("failed"), row(null)], false)).toBe(false);
		expect(pollInterval([], false)).toBe(false);
		expect(pollInterval(undefined, false)).toBe(false);
	});

	it("keeps polling while a rollout started here is open", () => {
		expect(pollInterval([row("succeeded")], true)).toBe(5000);
	});
});

describe("source drafts", () => {
	it("starts from what is stored", () => {
		expect(draftFromStack(paste)).toEqual({ yaml: paste.yaml, ref: "", composePath: "" });
		expect(draftFromStack(git)).toEqual({
			yaml: git.yaml,
			ref: "main",
			composePath: "deploy/compose.yml",
		});
	});

	it("sends the file for a pasted stack and the location for a git stack", () => {
		expect(sourceUpdate(paste, { yaml: "a: 1", ref: "x", composePath: "y" })).toEqual({
			yaml: "a: 1",
		});
		expect(sourceUpdate(git, { yaml: "ignored", ref: " dev ", composePath: " c.yml " })).toEqual({
			ref: "dev",
			composePath: "c.yml",
		});
	});

	it("validates what the server would reject", () => {
		expect(validateSourceDraft(paste, draftFromStack(paste))).toEqual({});
		expect(validateSourceDraft(paste, { ...draftFromStack(paste), yaml: "  \n" }).yaml).toMatch(
			/empty/,
		);
		expect(
			validateSourceDraft(paste, { ...draftFromStack(paste), yaml: "x".repeat(256 * 1024 + 1) })
				.yaml,
		).toMatch(/256 KiB/);
		expect(validateSourceDraft(git, draftFromStack(git))).toEqual({});
		const bad = validateSourceDraft(git, { yaml: "", ref: "a..b", composePath: "../x.yml" });
		expect(Object.keys(bad).sort()).toEqual(["composePath", "ref"]);
	});

	it("detects an edit", () => {
		expect(sourceChanged(paste, draftFromStack(paste))).toBe(false);
		expect(sourceChanged(paste, { ...draftFromStack(paste), yaml: `${paste.yaml}# x` })).toBe(true);
		expect(sourceChanged(git, { ...draftFromStack(git), ref: " main " })).toBe(false);
		expect(sourceChanged(git, { ...draftFromStack(git), ref: "dev" })).toBe(true);
	});

	it("describes where the file comes from", () => {
		expect(sourceFacts(paste)).toEqual([{ label: "Source", value: "Pasted file" }]);
		expect(sourceFacts(git)).toEqual([
			{ label: "Repository", value: "github.com/acme/shop" },
			{ label: "Ref", value: "main" },
			{ label: "File", value: "deploy/compose.yml" },
		]);
		expect(sourceSentence(paste)).toBe("Pasted compose file");
		expect(sourceSentence(git)).toBe("github.com/acme/shop at main, deploy/compose.yml");
	});
});

describe("preview freshness", () => {
	it("is stale without a preview or after any edit", () => {
		const before = previewSignature("cmp_1", { yaml: "a" });
		expect(isPreviewStale(null, before)).toBe(true);
		expect(isPreviewStale(before, before)).toBe(false);
		expect(isPreviewStale(before, previewSignature("cmp_1", { yaml: "ab" }))).toBe(true);
		expect(isPreviewStale(before, previewSignature("cmp_2", { yaml: "a" }))).toBe(true);
		expect(
			isPreviewStale(
				previewSignature("cmp_1", { ref: "main", composePath: "a.yml" }),
				previewSignature("cmp_1", { ref: "dev", composePath: "a.yml" }),
			),
		).toBe(true);
	});
});

describe("applyBlockers", () => {
	it("lets a clean change through", () => {
		const d = diff({ changes: [{ name: "web", kind: "create" }] as StackDiff["changes"] });
		expect(applyBlockers(d, options(), everything())).toEqual([]);
	});

	it("blocks on file errors, naming how many", () => {
		const issue = { service: "web", construct: "build", reason: "no", severity: "error" } as const;
		const d = diff({ ok: false, issues: [issue, { ...issue, construct: "ports" }] });
		expect(applyBlockers(d, options(), everything())).toEqual([
			"The file has 2 errors. Fix them before applying.",
		]);
		expect(applyBlockers(diff({ ok: false }), options(), everything())[0]).toMatch(
			/cannot be applied/,
		);
	});

	it("does not block on warnings", () => {
		const warn = { service: null, construct: "x", reason: "y", severity: "warning" } as const;
		const d = diff({
			issues: [warn],
			changes: [{ name: "a", kind: "create" }] as StackDiff["changes"],
		});
		expect(applyBlockers(d, options(), everything())).toEqual([]);
	});

	it("blocks names that other services own", () => {
		const d = diff({ nameConflicts: ["db", "web"] });
		expect(applyBlockers(d, options(), everything())[0]).toMatch(/db and web/);
	});

	it("checks the permission behind each option", () => {
		const changed = diff({ changes: [{ name: "a", kind: "create" }] as StackDiff["changes"] });
		const updateOnly = caller("service:update");
		expect(applyBlockers(changed, options({ deploy: true }), updateOnly)).toHaveLength(1);
		expect(applyBlockers(changed, options({ deploy: false }), updateOnly)).toEqual([]);
		expect(applyBlockers(changed, options({ prune: true, deploy: false }), updateOnly)[0]).toMatch(
			/delete services/,
		);
		expect(applyBlockers(changed, options(), caller())[0]).toMatch(/update services/);
	});

	it("needs secret permissions for the secrets it would write", () => {
		const d = diff({ secrets: { create: ["A"], update: ["B"], remove: [] } });
		const u = caller("service:update", "service:deploy");
		expect(applyBlockers(d, options(), u)).toHaveLength(2);
		expect(
			applyBlockers(
				d,
				options(),
				caller("service:update", "service:deploy", "secret:create", "secret:update"),
			),
		).toEqual([]);
	});

	it("says when nothing would change and nothing is deployed", () => {
		expect(applyBlockers(diff(), options({ deploy: false }), everything())[0]).toMatch(
			/Nothing would change/,
		);
		expect(applyBlockers(diff(), options({ deploy: true }), everything())).toEqual([]);
	});

	it("counts a changed file as a change", () => {
		const d = diff({ yaml: "b", previousYaml: "a" });
		expect(applyBlockers(d, options({ deploy: false }), everything())).toEqual([]);
	});
});

describe("applyRequest and removableNames", () => {
	it("builds the redeploy input from the previewed edit", () => {
		expect(applyRequest("cmp_1", { yaml: "a" }, options({ prune: true }))).toEqual({
			id: "cmp_1",
			source: { yaml: "a" },
			prune: true,
			deploy: true,
		});
	});

	it("lists services that left the file", () => {
		const d = diff({
			changes: [
				{ name: "web", kind: "unchanged" },
				{ name: "old", kind: "remove" },
			] as StackDiff["changes"],
		});
		expect(removableNames(d)).toEqual(["old"]);
	});
});

describe("sentences", () => {
	it("joins names without flooding the page", () => {
		expect(joinNames([])).toBe("");
		expect(joinNames(["a"])).toBe("a");
		expect(joinNames(["a", "b"])).toBe("a and b");
		expect(joinNames(["a", "b", "c"])).toBe("a, b and c");
		expect(joinNames(["a", "b", "c", "d", "e", "f"])).toBe("a, b, c, d and 2 more");
	});

	it("describes secret changes by name only", () => {
		expect(secretChangeSentences({ create: [], update: [], remove: [] })).toEqual([]);
		expect(
			secretChangeSentences({ create: ["DB_PASSWORD"], update: ["A", "B"], remove: ["OLD"] }),
		).toEqual([
			"1 secret will be created: DB_PASSWORD.",
			"2 secrets will get a new value: A and B.",
			"1 secret will be deleted because the stack no longer needs it: OLD.",
		]);
	});

	const result = (over: Partial<StackRedeployResult> = {}): StackRedeployResult =>
		({
			changes: [],
			secrets: { create: [], update: [], remove: [] },
			removedFromFile: [],
			pruned: [],
			pruneFailures: [],
			notes: [],
			warnings: [],
			deployments: [],
			...over,
		}) as StackRedeployResult;

	it("summarizes what an apply did", () => {
		const r = result({
			changes: [
				{ name: "api", kind: "create" },
				{ name: "web", kind: "update", changedKeys: ["image"] },
				{ name: "db", kind: "unchanged" },
			] as StackRedeployResult["changes"],
			secrets: { create: ["TOKEN"], update: [], remove: [] },
			pruned: ["old"],
			pruneFailures: [{ name: "stuck", message: "node offline" }],
			deployments: [
				{ serviceId: "svc_1", name: "web", state: "queued", deploymentId: "dep_1", error: null },
			],
		});
		expect(resultSentences(r)).toEqual([
			"Created 1 service: api.",
			"Updated 1 service: web.",
			"Created 1 secret: TOKEN.",
			"Removed 1 service from the nodes: old. Their volumes were kept.",
			"Could not remove stuck: node offline",
		]);
		expect(resultHeadline(r)).toBe("Changes saved, rolling out");
	});

	it("says so when nothing changed or was deployed", () => {
		expect(resultSentences(result())).toEqual(["No service changed.", "Nothing was deployed."]);
		expect(resultHeadline(result())).toBe("Nothing needed saving");
		expect(
			resultHeadline(
				result({
					changes: [
						{ name: "a", kind: "update", changedKeys: [] },
					] as StackRedeployResult["changes"],
				}),
			),
		).toBe("Changes saved");
	});

	it("reports services left running", () => {
		const one = resultSentences(result({ removedFromFile: ["old"] }));
		expect(one).toContain("old is no longer in the file and is still running.");
		const two = resultSentences(result({ removedFromFile: ["a", "b"] }));
		expect(two).toContain("a and b are no longer in the file and are still running.");
	});
});

describe("environment text", () => {
	it("counts the lines that keep a stored credential", () => {
		const text = `A=1\nDB_PASSWORD=${MASK}\n# KEY=${MASK}\nTOKEN = ${MASK}\nEMPTY=\n`;
		expect(maskedLines(text)).toBe(2);
		expect(maskedLines("")).toBe(0);
	});
});

describe("rollout services", () => {
	it("covers only the services the server queued, with their dependencies", () => {
		const services = [
			{ id: "svc_1", name: "db" },
			{ id: "svc_2", name: "web" },
			{ id: "svc_3", name: "left" },
		];
		const queued = [
			{ serviceId: "svc_1", state: "queued", deploymentId: "dep_1", error: null },
			{ serviceId: "svc_2", state: "waiting", deploymentId: null, error: null },
		] as const;
		const deps = dependencyMap([
			{ name: "db", dependsOn: [] },
			{ name: "web", dependsOn: ["db"] },
		]);
		expect(plannedServices(services, queued, deps)).toEqual([
			{ id: "svc_1", name: "db", dependsOn: [] },
			{ id: "svc_2", name: "web", dependsOn: ["db"] },
		]);
		expect(plannedServices(services, queued, new Map())[1]?.dependsOn).toEqual([]);
	});
});

describe("delete", () => {
	it("explains what is removed and what is kept", () => {
		expect(deleteSentence(3, { purgeVolumes: false, force: false })).toBe(
			"Every service of this stack (3) is stopped, taken off its node and deleted. The data in their volumes is kept on the nodes.",
		);
		expect(deleteSentence(1, { purgeVolumes: true, force: false })).toMatch(/deleted too/);
		expect(deleteSentence(0, { purgeVolumes: false, force: false })).toMatch(/no services left/);
	});
});

describe("errors", () => {
	const info = (over: Partial<ApiErrorInfo>): ApiErrorInfo => ({
		code: undefined,
		message: "Boom",
		issues: [],
		...over,
	});

	it("turns a permission failure into a sentence about permissions", () => {
		expect(friendlyError(info({ code: "FORBIDDEN" }), "env")).toMatch(/secrets/);
		expect(friendlyError(info({ code: "FORBIDDEN" }), "delete")).toMatch(/delete/);
		expect(friendlyError(info({ code: "CONFLICT", message: "Taken" }), "apply")).toBe("Taken");
	});

	it("keys field errors by input path and keeps the rest form-wide", () => {
		expect(
			failureMessages(info({ issues: [{ path: "envText", message: "Too long" }] }), "env"),
		).toEqual({ envText: "Too long" });
		expect(failureMessages(info({}), "env")).toEqual({ "": "Boom" });
		expect(failureMessages(info({ code: "FORBIDDEN" }), "env")[""]).toMatch(/Your role/);
	});
});

describe("diffHunks", () => {
	const lines = (spec: string): DiffLine[] =>
		[...spec].map((c, i) => ({
			kind: c === "+" ? "add" : c === "-" ? "remove" : "same",
			text: `l${i}`,
		}));

	it("keeps context around changes and folds the rest", () => {
		const rows = diffHunks(lines("=========+========="), 2);
		expect(rows.map((r) => r.kind)).toEqual(["gap", "same", "same", "add", "same", "same", "gap"]);
		expect(rows[0]).toMatchObject({ hidden: 7 });
		expect(rows.at(-1)).toMatchObject({ hidden: 7 });
	});

	it("merges changes that are close together", () => {
		const rows = diffHunks(lines("+==-"), 2);
		expect(rows.map((r) => r.kind)).toEqual(["add", "same", "same", "remove"]);
	});

	it("is empty for no lines and a single gap when nothing changed", () => {
		expect(diffHunks([], 2)).toEqual([]);
		expect(diffHunks(lines("====="), 2)).toEqual([{ id: 0, kind: "gap", hidden: 5 }]);
	});

	it("gives every row a distinct id", () => {
		const rows = diffHunks(lines("=+=====+="), 1);
		expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
	});
});
