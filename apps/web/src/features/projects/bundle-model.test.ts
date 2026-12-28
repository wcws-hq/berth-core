import type { ProjectBundle } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	buildImportRequest,
	bundleCounts,
	defaultOptions,
	EMPTY_MAPPING,
	exportFileName,
	leftOutVariables,
	newImportKey,
	nodeNeeds,
	providerNeeds,
	readBundle,
	registryNeeds,
	reviewNotes,
	secretsByEnvironment,
	secretsLink,
	suggestIntegrationMap,
	suggestNodeMap,
	unmappedNodes,
	validateOptions,
} from "./bundle-model";

const raw = () => ({
	format: "wcws.project",
	version: 1,
	project: { name: "Storefront", slug: "storefront", description: "Shop" },
	tags: [{ name: "shop", color: "teal" }],
	environments: [
		{ ref: "env-1", name: "Production", slug: "production", podSecurity: "restricted" },
		{ ref: "env-2", name: "Staging", slug: "staging", podSecurity: "restricted" },
	],
	nodes: [
		{ ref: "node-1", name: "edge", runtime: "docker" },
		{ ref: "node-2", name: "cluster", runtime: "kubernetes" },
		{ ref: "node-3", name: "unused", runtime: "docker" },
	],
	gitProviders: [
		{ ref: "git-1", name: "acme-github", kind: "github", baseUrl: null },
		{ ref: "git-2", name: "orphan", kind: "gitlab", baseUrl: null },
	],
	registries: [{ host: "registry.example.com" }],
	services: [
		{
			environmentRef: "env-1",
			name: "web",
			kind: "app",
			nodeRef: "node-1",
			spec: {
				source: { type: "image", image: "nginx:1.27.2" },
				secretEnv: [{ name: "API_KEY", secretName: "api-key" }],
				ports: [{ container: 80 }],
			},
			requires: { certificateHosts: ["shop.example.com"] },
		},
		{
			environmentRef: "env-1",
			name: "api",
			kind: "app",
			nodeRef: "node-2",
			spec: {
				source: { type: "image", image: "registry.example.com/acme/api:1" },
				ports: [{ container: 80 }],
			},
			requires: { registryHost: "registry.example.com" },
		},
		{
			environmentRef: "env-2",
			name: "worker",
			kind: "app",
			nodeRef: "node-1",
			spec: { source: { type: "git", repoUrl: "https://github.com/acme/shop.git", ref: "main" } },
			requires: { gitProviderRef: "git-1" },
		},
	],
	secrets: [{ environmentRef: "env-2", name: "deploy-key" }],
	stacks: [
		{
			ref: "stack-1",
			environmentRef: "env-2",
			name: "Cache",
			slug: "cache",
			sourceKind: "paste",
			yaml: "services: {}\n",
			envText: "A=1\n",
			secretKeys: ["DB_PASSWORD"],
			nodeRef: "node-2",
			namePrefix: null,
			requires: {},
		},
	],
});

function bundle(): ProjectBundle {
	const result = readBundle(JSON.stringify(raw()));
	if (!result.ok) throw new Error(result.message);
	return result.bundle;
}

describe("readBundle", () => {
	it("parses a valid bundle", () => {
		expect(readBundle(JSON.stringify(raw())).ok).toBe(true);
	});

	it("asks for input when empty", () => {
		expect(readBundle("  ")).toMatchObject({
			ok: false,
			message: expect.stringContaining("Choose"),
		});
	});

	it("rejects text that is not JSON", () => {
		expect(readBundle("{nope")).toMatchObject({ ok: false, message: "This is not valid JSON." });
	});

	it("recognises a JSON file that is not a bundle", () => {
		expect(readBundle('{"name":"package"}')).toMatchObject({
			ok: false,
			message: expect.stringContaining("not a Berth project bundle"),
		});
	});

	it("reports a wrong version with the path", () => {
		const result = readBundle(JSON.stringify({ ...raw(), version: 2 }));
		expect(result).toMatchObject({ ok: false, message: "The bundle is not valid." });
		if (!result.ok) expect(result.issues[0]?.path).toBe("version");
	});

	it("shows at most five issues, each with its path", () => {
		const broken = raw();
		broken.services = broken.services.map((s) => ({
			...s,
			nodeRef: "node-9",
			environmentRef: "env-9",
		}));
		const result = readBundle(JSON.stringify(broken));
		if (result.ok) throw new Error("expected a failure");
		expect(result.issues).toHaveLength(5);
		expect(result.issues[0]?.path).toMatch(/^services\.\d+\./);
	});

	it("rejects unknown keys and prototype keys", () => {
		expect(readBundle(JSON.stringify({ ...raw(), extra: true })).ok).toBe(false);
		expect(readBundle('{"format":"wcws.project","__proto__":{"x":1}}').ok).toBe(false);
	});

	it("rejects an oversized file before parsing it", () => {
		const big = `{"format":"wcws.project","pad":"${"x".repeat(3 * 1024 * 1024)}"}`;
		expect(readBundle(big)).toMatchObject({
			ok: false,
			message: expect.stringContaining("larger than"),
		});
	});
});

describe("needs", () => {
	it("lists only nodes, providers and registries something uses", () => {
		const b = bundle();
		expect(nodeNeeds(b)).toEqual([
			{ ref: "node-1", name: "edge", runtime: "docker", services: 2, stacks: 0 },
			{ ref: "node-2", name: "cluster", runtime: "kubernetes", services: 1, stacks: 1 },
		]);
		expect(providerNeeds(b)).toEqual([
			{ ref: "git-1", name: "acme-github", kind: "github", uses: 1 },
		]);
		expect(registryNeeds(b)).toEqual([{ host: "registry.example.com", uses: 1 }]);
	});
});

describe("suggestNodeMap", () => {
	const needs = nodeNeeds(bundle());
	it("matches by name first, then by the only node of the same runtime", () => {
		expect(
			suggestNodeMap(needs, [
				{ id: "nod_a", name: "edge", runtime: "docker", status: "online" },
				{ id: "nod_b", name: "k8s-prod", runtime: "kubernetes", status: "offline" },
			]),
		).toEqual({ "node-1": "nod_a", "node-2": "nod_b" });
	});

	it("does not guess between several nodes and never suggests a revoked one", () => {
		expect(
			suggestNodeMap(needs, [
				{ id: "nod_a", name: "one", runtime: "docker", status: "online" },
				{ id: "nod_b", name: "two", runtime: "docker", status: "online" },
				{ id: "nod_c", name: "cluster", runtime: "kubernetes", status: "revoked" },
			]),
		).toEqual({});
	});
});

describe("suggestIntegrationMap", () => {
	it("matches providers by name and kind and registries by host", () => {
		const b = bundle();
		expect(
			suggestIntegrationMap(providerNeeds(b), registryNeeds(b), {
				providers: [
					{ id: "gpr_1", name: "acme-github", kind: "gitlab" },
					{ id: "gpr_2", name: "acme-github", kind: "github" },
				],
				registries: [{ id: "reg_1", host: "registry.example.com" }],
			}),
		).toEqual({
			gitProviders: { "git-1": "gpr_2" },
			registries: { "registry.example.com": "reg_1" },
		});
	});
});

describe("unmappedNodes", () => {
	it("names the refs without a node", () => {
		const needs = nodeNeeds(bundle());
		expect(unmappedNodes(needs, EMPTY_MAPPING)).toEqual(["node-1", "node-2"]);
		expect(
			unmappedNodes(needs, { ...EMPTY_MAPPING, nodes: { "node-1": "nod_a", "node-2": "" } }),
		).toEqual(["node-2"]);
		expect(
			unmappedNodes(needs, { ...EMPTY_MAPPING, nodes: { "node-1": "nod_a", "node-2": "nod_b" } }),
		).toEqual([]);
	});
});

describe("validateOptions", () => {
	it("accepts the bundle defaults", () => {
		expect(validateOptions(defaultOptions(bundle()))).toEqual({});
	});
	it("flags an empty name and an invalid slug", () => {
		expect(validateOptions({ projectName: " ", projectSlug: "Bad Slug" })).toEqual({
			projectName: "Give the project a name.",
			projectSlug: expect.stringContaining("Lowercase"),
		});
	});
});

describe("buildImportRequest", () => {
	it("sends only the mappings the bundle needs and drops empty choices", () => {
		const b = bundle();
		const request = buildImportRequest(
			b,
			{
				nodes: { "node-1": "nod_a", "node-2": "nod_b", "node-3": "nod_stray" },
				gitProviders: { "git-1": "gpr_1", "git-2": "gpr_x" },
				registries: { "registry.example.com": "" },
			},
			{ projectName: " Storefront copy ", projectSlug: "storefront-copy" },
			"web.import.abc",
		);
		expect(request).toMatchObject({
			nodeMap: { "node-1": "nod_a", "node-2": "nod_b" },
			gitProviderMap: { "git-1": "gpr_1" },
			registryMap: {},
			projectName: "Storefront copy",
			projectSlug: "storefront-copy",
			idempotencyKey: "web.import.abc",
		});
		expect(request.bundle).toBe(b);
	});
});

describe("review", () => {
	it("lists secret names per environment, including the ones only the bundle lists", () => {
		expect(secretsByEnvironment(bundle())).toEqual([
			{ slug: "production", name: "Production", secrets: ["api-key"] },
			{ slug: "staging", name: "Staging", secrets: ["deploy-key"] },
		]);
		expect(bundleCounts(bundle())).toEqual({
			environments: 2,
			services: 3,
			stacks: 1,
			tags: 1,
			secrets: 2,
		});
	});

	it("warns about unmapped integrations, certificates, stack keys and a runtime change", () => {
		const notes = reviewNotes(
			bundle(),
			{ nodes: { "node-1": "nod_a", "node-2": "nod_b" }, gitProviders: {}, registries: {} },
			[
				{ id: "nod_a", name: "mac", runtime: "kubernetes", status: "online" },
				{ id: "nod_b", name: "k8s", runtime: "kubernetes", status: "online" },
			],
		);
		expect(notes).toEqual([
			"edge ran on docker; mac runs on kubernetes.",
			"No git provider chosen for acme-github: private repositories cannot be cloned until you attach one.",
			"No registry chosen for registry.example.com: images are pulled without credentials.",
			"web: shop.example.com used an uploaded certificate. Certificates are not exported; attach one again.",
			"Cache: set DB_PASSWORD in the stack environment after the import.",
		]);
	});

	it("has nothing to say when everything is mapped", () => {
		const b = bundle();
		const notes = reviewNotes(
			{
				...b,
				services: b.services.map((s) => ({
					...s,
					requires: { ...s.requires, certificateHosts: [] },
				})),
				stacks: [],
			},
			{
				nodes: { "node-1": "nod_a", "node-2": "nod_b" },
				gitProviders: { "git-1": "gpr_1" },
				registries: { "registry.example.com": "reg_1" },
			},
			[
				{ id: "nod_a", name: "edge", runtime: "docker", status: "online" },
				{ id: "nod_b", name: "cluster", runtime: "kubernetes", status: "online" },
			],
		);
		expect(notes).toEqual([]);
	});
});

describe("leftOutVariables", () => {
	it("is empty for an older bundle without the field", () => {
		expect(leftOutVariables(bundle())).toEqual([]);
	});

	it("names environment, service, field and key, never a value", () => {
		const withRedacted = {
			...raw(),
			redactedValues: [
				{ environmentRef: "env-1", service: "web", field: "env", key: "DB_PASSWORD" },
				{ environmentRef: "env-2", service: "worker", field: "build.args", key: "NPM_TOKEN" },
			],
		};
		const read = readBundle(JSON.stringify(withRedacted));
		if (!read.ok) throw new Error(read.message);
		expect(leftOutVariables(read.bundle)).toEqual([
			{ environmentSlug: "production", service: "web", field: "env", key: "DB_PASSWORD" },
			{ environmentSlug: "staging", service: "worker", field: "build.args", key: "NPM_TOKEN" },
		]);
	});

	it("refuses a left-out entry for an unknown service or a stray key", () => {
		const bad = {
			...raw(),
			redactedValues: [{ environmentRef: "env-1", service: "ghost", field: "env", key: "X" }],
		};
		expect(readBundle(JSON.stringify(bad)).ok).toBe(false);
		const withValue = {
			...raw(),
			redactedValues: [
				{ environmentRef: "env-1", service: "web", field: "env", key: "X", value: "v" },
			],
		};
		expect(readBundle(JSON.stringify(withValue)).ok).toBe(false);
	});
});

describe("small helpers", () => {
	it("names the download after the slug", () => {
		expect(exportFileName("storefront")).toBe("storefront.wcws.json");
	});
	it("links to the secrets of one environment", () => {
		expect(secretsLink("prj_1", "env_2")).toBe("/secrets?project=prj_1&env=env_2");
	});
	it("makes a prefixed, unique key per session", () => {
		const a = newImportKey();
		expect(a).toMatch(/^web\.import\./);
		expect(newImportKey()).not.toBe(a);
		expect(newImportKey(() => "fixed")).toBe("web.import.fixed");
	});
});
