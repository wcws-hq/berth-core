import { describe, expect, it } from "vitest";
import {
	buildPreviewRequest,
	byteLength,
	CHANGE_LABEL,
	type ComposePreview,
	countChanges,
	creationBlockers,
	deploymentLabel,
	deploymentTone,
	draftSignature,
	EMPTY_DRAFT,
	hasPendingChanges,
	issuesByService,
	lineDiff,
	MAX_DIFF_LINES,
	missingVariables,
	type StackDiff,
	serviceFacts,
	splitIssues,
	stackSlug,
	summarizePreview,
	validateDraft,
} from "./compose-model";

const draft = (over: Partial<typeof EMPTY_DRAFT> = {}) => ({
	...EMPTY_DRAFT,
	name: "Shop",
	environmentId: "env_1",
	nodeId: "nod_1",
	yaml: "services:\n  a:\n    image: nginx\n",
	...over,
});

describe("stackSlug", () => {
	it("matches the server rule", () => {
		expect(stackSlug("My Shop!")).toBe("my-shop");
		expect(stackSlug("  --  ")).toBe("stack");
		expect(stackSlug("x".repeat(60))).toHaveLength(48);
	});
});

describe("validateDraft", () => {
	it("accepts a pasted file and a git source", () => {
		expect(validateDraft(draft())).toEqual({});
		expect(
			validateDraft(
				draft({
					sourceKind: "git",
					gitProviderId: "gpr_1",
					repoUrl: "https://github.com/acme/shop.git",
					yaml: "",
				}),
			),
		).toEqual({});
	});

	it("names what is missing", () => {
		const e = validateDraft(draft({ name: " ", environmentId: "", nodeId: "", yaml: "" }));
		expect(Object.keys(e).sort()).toEqual(["environmentId", "name", "nodeId", "yaml"]);
	});

	it("rejects oversized text by bytes, not characters", () => {
		expect(byteLength("é")).toBe(2);
		expect(validateDraft(draft({ yaml: "é".repeat(140_000) })).yaml).toMatch(/256 KiB/);
		expect(validateDraft(draft({ envText: "A=".padEnd(70_000, "x") })).envText).toMatch(/64 KiB/);
	});

	it.each([
		["http URL", { repoUrl: "http://github.com/a/b" }, "repoUrl"],
		["credentials in the URL", { repoUrl: "https://user:pw@github.com/a/b" }, "repoUrl"],
		["option-like ref", { ref: "--upload-pack=x" }, "ref"],
		["traversing ref", { ref: "a..b" }, "ref"],
		["absolute path", { composePath: "/etc/x" }, "composePath"],
		["parent path", { composePath: "../x.yml" }, "composePath"],
		["empty segment", { composePath: "a//b.yml" }, "composePath"],
	])("rejects a git source with %s", (_label, over, field) => {
		const e = validateDraft(
			draft({
				sourceKind: "git",
				gitProviderId: "gpr_1",
				repoUrl: "https://github.com/acme/shop",
				...over,
			}),
		);
		expect(e[field as keyof typeof e]).toBeTruthy();
	});

	it("needs a provider for git", () => {
		expect(
			validateDraft(draft({ sourceKind: "git", repoUrl: "https://github.com/a/b" })).gitProviderId,
		).toBeTruthy();
	});
});

describe("preview request", () => {
	it("sends only the fields of the chosen source", () => {
		expect(buildPreviewRequest(draft())).toEqual({
			environmentId: "env_1",
			name: "Shop",
			nodeId: "nod_1",
			source: { kind: "paste", yaml: "services:\n  a:\n    image: nginx\n" },
			envText: "",
		});
		const git = buildPreviewRequest(
			draft({
				sourceKind: "git",
				gitProviderId: "gpr_1",
				repoUrl: " https://github.com/a/b ",
				ref: " dev ",
				prefixNames: false,
			}),
		);
		expect(git.source).toEqual({
			kind: "git",
			gitProviderId: "gpr_1",
			repoUrl: "https://github.com/a/b",
			ref: "dev",
			composePath: "docker-compose.yml",
		});
		expect(git.namePrefix).toBeNull();
	});

	it("changes signature when anything it was computed from changes", () => {
		expect(draftSignature(draft())).toBe(draftSignature(draft()));
		expect(draftSignature(draft())).not.toBe(draftSignature(draft({ envText: "A=1" })));
		expect(draftSignature(draft())).not.toBe(draftSignature(draft({ prefixNames: false })));
	});
});

describe("issues and variables", () => {
	const issues = [
		{ service: "a", construct: "a.privileged", reason: "no", severity: "error" as const },
		{ service: "a", construct: "a.labels", reason: "ignored", severity: "warning" as const },
		{ service: null, construct: "networks", reason: "ignored", severity: "warning" as const },
	];
	it("splits and groups", () => {
		const { errors, warnings } = splitIssues(issues);
		expect([errors.length, warnings.length]).toEqual([1, 2]);
		const grouped = issuesByService(issues);
		expect(grouped.get("a")).toHaveLength(2);
		expect(grouped.get("")).toHaveLength(1);
	});
	it("lists variables that are neither defined nor defaulted", () => {
		const refs = [
			{ name: "A", services: [], required: false, hasDefault: true, defined: false, secret: false },
			{
				name: "B",
				services: [],
				required: false,
				hasDefault: false,
				defined: false,
				secret: false,
			},
			{ name: "C", services: [], required: true, hasDefault: false, defined: true, secret: true },
		];
		expect(missingVariables(refs).map((r) => r.name)).toEqual(["B"]);
	});
});

describe("preview summary", () => {
	const service = (name: string, built: boolean) =>
		({
			name,
			composeName: name,
			built,
			dependsOn: [],
			spec: {
				source: built
					? {
							type: "git",
							repoUrl: "https://github.com/a/b",
							ref: "main",
							rootDir: "api",
							build: { type: "dockerfile", dockerfilePath: "Dockerfile", target: "prod", args: {} },
						}
					: { type: "image", image: "nginx:1.27" },
				ports: [{ container: 80, protocol: "tcp" }],
				volumes: [{ name: "data", mountPath: "/data", sizeGiB: 1 }],
				health: undefined,
			},
		}) as unknown as ComposePreview["services"][number];
	const preview = (over: Partial<ComposePreview> = {}) =>
		({
			ok: true,
			slugTaken: false,
			nameConflicts: [],
			slug: "shop",
			issues: [],
			envRefs: [],
			secretNames: ["s1"],
			services: [service("a", false), service("b", true)],
			...over,
		}) as ComposePreview;

	it("counts and decides whether the stack can be created", () => {
		expect(summarizePreview(preview())).toMatchObject({
			services: 2,
			built: 1,
			images: 1,
			secrets: 1,
			creatable: true,
		});
		expect(summarizePreview(preview({ ok: false })).creatable).toBe(false);
		expect(summarizePreview(preview({ slugTaken: true })).creatable).toBe(false);
		expect(summarizePreview(preview({ nameConflicts: ["x"] })).creatable).toBe(false);
	});

	it("explains conflicts", () => {
		expect(creationBlockers(preview())).toEqual([]);
		expect(creationBlockers(preview({ slugTaken: true, nameConflicts: ["a", "b"] }))).toHaveLength(
			2,
		);
	});

	it("describes where a service comes from", () => {
		const [a, b] = preview().services;
		expect(serviceFacts(a as never)).toMatchObject({
			origin: "nginx:1.27",
			ports: "80/tcp",
			volumes: "data → /data",
			health: "none",
		});
		expect(serviceFacts(b as never).origin).toBe("api/Dockerfile · target prod");
	});
});

describe("lineDiff", () => {
	it("marks added, removed and unchanged lines", () => {
		expect(lineDiff("a\nb\nc", "a\nc\nd")).toEqual([
			{ kind: "same", text: "a" },
			{ kind: "remove", text: "b" },
			{ kind: "same", text: "c" },
			{ kind: "add", text: "d" },
		]);
	});
	it("handles empty sides and identical text", () => {
		expect(lineDiff("", "x")).toEqual([{ kind: "add", text: "x" }]);
		expect(lineDiff("x", "")).toEqual([{ kind: "remove", text: "x" }]);
		expect(lineDiff("x\ny", "x\ny")?.every((l) => l.kind === "same")).toBe(true);
	});
	it("refuses to diff huge files", () => {
		const big = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => String(i)).join("\n");
		expect(lineDiff(big, "x")).toBeNull();
	});
});

describe("changes", () => {
	const diff = (over: Partial<StackDiff> = {}) =>
		({
			changes: [
				{ name: "a", kind: "update", changedKeys: ["env"] },
				{ name: "b", kind: "create" },
				{ name: "c", kind: "unchanged" },
				{ name: "d", kind: "remove" },
			],
			secrets: { create: [], update: [], remove: [] },
			yaml: "x",
			previousYaml: "x",
			...over,
		}) as StackDiff;
	it("counts and detects pending changes", () => {
		expect(countChanges(diff().changes)).toEqual({ create: 1, update: 1, unchanged: 1, remove: 1 });
		expect(hasPendingChanges(diff())).toBe(true);
		expect(hasPendingChanges(diff({ changes: [{ name: "c", kind: "unchanged" }] }))).toBe(false);
		expect(hasPendingChanges(diff({ changes: [], yaml: "y" }))).toBe(true);
		expect(
			hasPendingChanges(diff({ changes: [], secrets: { create: ["s"], update: [], remove: [] } })),
		).toBe(true);
		expect(CHANGE_LABEL.remove).toBe("Not in the file");
	});
});

describe("deployment status", () => {
	it("maps status to tone and label", () => {
		expect(deploymentTone("succeeded")).toBe("success");
		expect(deploymentTone("failed")).toBe("danger");
		expect(deploymentTone("rolled_back")).toBe("danger");
		expect(deploymentTone("building")).toBe("accent");
		expect(deploymentTone(null)).toBe("neutral");
		expect(deploymentLabel(null)).toBe("Not deployed");
		expect(deploymentLabel("rolled_back")).toBe("Rolled back");
		expect(deploymentLabel("building")).toBe("Building");
	});
});
