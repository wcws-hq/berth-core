import { describe, expect, it } from "vitest";
import {
	buildDeployRequest,
	type CatalogEntry,
	type DeployFormValues,
	type DomainSlot,
	filterTemplates,
	keyForAttempt,
	monogram,
	requestSignature,
	tagCounts,
	validateDeployForm,
} from "./template-model";

const entry = (id: string, name: string, tags: string[], description = ""): CatalogEntry => ({
	id,
	name,
	description,
	version: "1.0.0",
	tags,
	logo: null,
});
const catalog = [
	entry("gitea-postgres", "Gitea", ["git", "scm", "self-hosted"], "Self-hosted Git service"),
	entry("grafana", "Grafana", ["monitoring", "self-hosted"]),
	entry("umami", "Umami", ["analytics", "self-hosted"], "Simple web analytics"),
	entry("matomo", "Matomo", ["analytics"]),
];

describe("filterTemplates", () => {
	it("searches name, id, description and tags", () => {
		expect(filterTemplates(catalog, "gitea", null).map((t) => t.id)).toEqual(["gitea-postgres"]);
		expect(filterTemplates(catalog, "WEB ANALYTICS", null).map((t) => t.id)).toEqual(["umami"]);
		expect(filterTemplates(catalog, "monitor", null).map((t) => t.id)).toEqual(["grafana"]);
	});

	it("combines a tag with the search", () => {
		expect(filterTemplates(catalog, "", "analytics").map((t) => t.id)).toEqual(["umami", "matomo"]);
		expect(filterTemplates(catalog, "mat", "analytics").map((t) => t.id)).toEqual(["matomo"]);
		expect(filterTemplates(catalog, "gitea", "analytics")).toEqual([]);
	});
});

describe("tagCounts", () => {
	it("orders by use, drops catch-all tags and respects the limit", () => {
		expect(tagCounts(catalog, 10)).toEqual([
			{ tag: "analytics", count: 2 },
			{ tag: "git", count: 1 },
			{ tag: "monitoring", count: 1 },
			{ tag: "scm", count: 1 },
		]);
		expect(tagCounts(catalog, 2)).toHaveLength(2);
	});
});

describe("monogram", () => {
	it("uses initials of two words, or the first two letters of one", () => {
		expect(monogram("Code Server")).toBe("CS");
		expect(monogram("it-tools")).toBe("IT");
		expect(monogram("Umami")).toBe("UM");
		expect(monogram("N")).toBe("N");
		expect(monogram("")).toBe("?");
	});
});

const slots: DomainSlot[] = [
	{ key: "web:3000", service: "web", port: 3000, defaultHost: "web-preview.localhost" },
];
const valid: DeployFormValues = {
	projectId: "prj_1",
	environmentId: "env_1",
	nodeId: "nod_1",
	baseDomain: "",
	customHosts: false,
	hosts: {},
	namePrefix: "",
};

describe("validateDeployForm", () => {
	it("accepts the defaults once a target is chosen", () => {
		expect(validateDeployForm(valid, slots)).toEqual({});
	});

	it("requires project, environment and node", () => {
		const errors = validateDeployForm(
			{ ...valid, projectId: "", environmentId: "", nodeId: "" },
			slots,
		);
		expect(Object.keys(errors).sort()).toEqual(["environmentId", "nodeId", "projectId"]);
	});

	it("checks the base domain only when hostnames are generated", () => {
		expect(
			validateDeployForm({ ...valid, baseDomain: "not a domain" }, slots).baseDomain,
		).toBeDefined();
		expect(
			validateDeployForm({ ...valid, baseDomain: "not a domain", customHosts: true }, slots)
				.baseDomain,
		).toBeUndefined();
	});

	it("checks per-slot hostnames and the name prefix", () => {
		const errors = validateDeployForm(
			{ ...valid, customHosts: true, hosts: { "web:3000": "bad host" }, namePrefix: "Prod One" },
			slots,
		);
		expect(errors["host:web:3000"]).toBeDefined();
		expect(errors.namePrefix).toBeDefined();
	});

	it("lets an empty slot fall back to its default", () => {
		expect(
			validateDeployForm({ ...valid, customHosts: true, hosts: { "web:3000": " " } }, slots),
		).toEqual({});
	});
});

describe("buildDeployRequest", () => {
	it("leaves out empty optional fields", () => {
		expect(buildDeployRequest("umami", valid, "web.k1")).toEqual({
			templateId: "umami",
			environmentId: "env_1",
			nodeId: "nod_1",
			domains: {},
			idempotencyKey: "web.k1",
		});
	});

	it("sends the base domain or explicit hosts, never both", () => {
		const generated = buildDeployRequest(
			"umami",
			{ ...valid, baseDomain: " Apps.Example.com " },
			"k",
		);
		expect(generated.baseDomain).toBe("apps.example.com");
		const custom = buildDeployRequest(
			"umami",
			{
				...valid,
				baseDomain: "apps.example.com",
				customHosts: true,
				hosts: { "web:3000": "Stats.Example.com", other: "" },
			},
			"k",
		);
		expect(custom.baseDomain).toBeUndefined();
		expect(custom.domains).toEqual({ "web:3000": "stats.example.com" });
	});
});

describe("idempotency key per attempt", () => {
	const make = () => {
		let n = 0;
		return () => `key-${++n}`;
	};

	it("reuses the key while the request is unchanged and renews it when it changes", () => {
		const state = { current: null };
		const next = make();
		const a = requestSignature(buildDeployRequest("umami", valid, "x"));
		const b = requestSignature(buildDeployRequest("umami", { ...valid, namePrefix: "two" }, "x"));
		expect(keyForAttempt(state, a, next)).toBe("key-1");
		expect(keyForAttempt(state, a, next)).toBe("key-1");
		expect(keyForAttempt(state, b, next)).toBe("key-2");
	});

	it("ignores host ordering in the signature", () => {
		const one = requestSignature({
			templateId: "t",
			environmentId: "e",
			nodeId: "n",
			domains: { a: "x.io", b: "y.io" },
		});
		const two = requestSignature({
			templateId: "t",
			environmentId: "e",
			nodeId: "n",
			domains: { b: "y.io", a: "x.io" },
		});
		expect(one).toBe(two);
	});
});
