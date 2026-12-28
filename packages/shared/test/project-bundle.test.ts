import { describe, expect, it } from "vitest";
import { MAX_BUNDLE_BYTES, parseProjectBundle, specSecretNames } from "../src";

const bundle = () => ({
	format: "wcws.project",
	version: 1,
	project: { name: "Storefront", slug: "storefront", description: "" },
	tags: [{ name: "shop", color: "teal" }],
	environments: [
		{ ref: "env-1", name: "Production", slug: "production", podSecurity: "restricted" },
	],
	nodes: [{ ref: "node-1", name: "edge", runtime: "docker" }],
	gitProviders: [],
	registries: [],
	services: [
		{
			environmentRef: "env-1",
			name: "web",
			kind: "app",
			nodeRef: "node-1",
			spec: { source: { type: "image", image: "nginx:1.27.2" }, ports: [{ container: 80 }] },
			requires: {},
		},
	],
	secrets: [],
	stacks: [],
});

const issuesOf = (raw: unknown): string[] => {
	const result = parseProjectBundle(raw);
	return result.ok ? [] : result.issues.map((i) => `${i.path}: ${i.message}`);
};

describe("parseProjectBundle", () => {
	it("accepts a bundle and applies the spec defaults", () => {
		const result = parseProjectBundle(bundle());
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const spec = result.bundle.services[0]?.spec;
		expect(spec?.replicas).toBe(1);
		expect(spec?.security.profile).toBe("restricted");
		expect(result.bundle.services[0]?.requires.certificateHosts).toEqual([]);
	});

	it("reports unknown keys with their path, at any depth", () => {
		const b = bundle();
		(b.services[0]?.spec as Record<string, unknown>).hostNetwork = true;
		expect(issuesOf(b)).toContain("services.0.spec.hostNetwork: unknown key");
		expect(issuesOf({ ...bundle(), extra: 1 })).toHaveLength(1);
	});

	it("reports spec schema failures with their path", () => {
		const b = bundle();
		(b.services[0]?.spec as { ports: unknown[] }).ports = [{ container: 0 }];
		expect(issuesOf(b).some((i) => i.startsWith("services.0.spec.ports.0.container:"))).toBe(true);
	});

	it("refuses installation ids inside a spec", () => {
		const b = bundle();
		const withId = {
			...b,
			services: b.services.map((s) => ({
				...s,
				spec: { source: { type: "image", image: "nginx:1.27.2", registryId: "reg_1" } },
			})),
		};
		expect(issuesOf(withId)).toEqual([
			"services.0.spec.source.registryId: installation ids are not allowed in a bundle (use the requires block)",
		]);
	});

	it("checks references between the parts", () => {
		const b = bundle();
		const svc = b.services[0] as Record<string, unknown>;
		svc.nodeRef = "node-9";
		svc.environmentRef = "env-9";
		svc.stackRef = "stack-9";
		const issues = issuesOf(b);
		expect(issues).toContain("services.0.environmentRef: unknown environment ref");
		expect(issues).toContain("services.0.nodeRef: unknown node ref");
		expect(issues).toContain("services.0.stackRef: unknown stack ref");
	});

	it("rejects prototype keys, deep nesting and oversize input", () => {
		expect(issuesOf(JSON.parse('{"__proto__":{"x":1}}'))[0]).toContain("__proto__");
		let deep: unknown = 1;
		for (let i = 0; i < 100; i++) deep = { a: deep };
		expect(issuesOf(deep)[0]).toContain("nested too deeply");
		const huge = {
			...bundle(),
			project: { name: "x", slug: "x", description: "d".repeat(MAX_BUNDLE_BYTES) },
		};
		expect(issuesOf(huge)[0]).toContain("larger than");
	});

	it("rejects values that are not JSON", () => {
		expect(issuesOf(undefined)).toHaveLength(1);
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(issuesOf(cyclic)).toHaveLength(1);
	});

	it("round trips database links and refuses a clashing or misplaced link", () => {
		const b = bundle();
		const spec = b.services[0]?.spec as Record<string, unknown>;
		spec.databaseLinks = [{ env: "DATABASE_URL", service: "orders" }];
		const first = parseProjectBundle(b);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		const links = first.bundle.services[0]?.spec.databaseLinks;
		expect(links).toEqual([{ env: "DATABASE_URL", service: "orders", part: "url" }]);
		const second = parseProjectBundle(JSON.parse(JSON.stringify(first.bundle)));
		expect(second.ok && second.bundle.services[0]?.spec.databaseLinks).toEqual(links);

		spec.env = { DATABASE_URL: "x" };
		expect(issuesOf(b)).toEqual([
			"services.0.spec.databaseLinks.0.env: DATABASE_URL is already set by a variable, a secret or another link.",
		]);

		const onDb = bundle();
		const dbSpec = onDb.services[0]?.spec as Record<string, unknown>;
		dbSpec.database = { engine: "postgres", version: "16", databaseName: "app", username: "app" };
		dbSpec.databaseLinks = [{ env: "X", service: "other" }];
		expect(issuesOf(onDb)).toEqual([
			"services.0.spec.databaseLinks: A database cannot link to another database.",
		]);
	});
});

describe("specSecretNames", () => {
	it("collects env, basic-auth and secret-file references once each", () => {
		expect(
			specSecretNames({
				secretEnv: [
					{ name: "A", secretName: "api-key" },
					{ name: "B", secretName: "api-key" },
				],
				basicAuth: { users: [{ username: "admin", secretName: "admin-pass" }] },
				configMounts: [
					{
						mountPath: "/etc/app",
						files: [
							{ name: "plain", content: "x" },
							{ name: "token", secret: true, secretName: "conf-token" },
						],
					},
				],
			}).sort(),
		).toEqual(["admin-pass", "api-key", "conf-token"]);
	});
});
