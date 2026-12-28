import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateServiceSpecPolicy, hasErrors, ServiceSpecSchema, SLUG_RE } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	catalogSource,
	getTemplate,
	instantiateTemplate,
	listTemplates,
	TemplateNotFoundError,
} from "../src/index";
import { isSecretEntry } from "../src/secret-entry";
import { seededRandom } from "./seeded";

const vendorDir = join(import.meta.dirname, "..", "vendor");
const options = (seed: string) => ({
	projectSlug: "demo",
	nodeId: "nod_test",
	random: seededRandom(seed),
	now: () => new Date(0),
});
const ids = listTemplates().map((t) => t.id);

describe("catalog", () => {
	it("ships a broad vendored set pinned to an upstream commit", () => {
		expect(ids.length).toBeGreaterThanOrEqual(35);
		expect(catalogSource()).toEqual({
			repository: "Dokploy/templates",
			commit: expect.stringMatching(/^[0-9a-f]{40}$/),
		});
		expect(readFileSync(join(vendorDir, "NOTICE"), "utf8")).toContain(catalogSource().commit);
		expect(readFileSync(join(vendorDir, "LICENSE"), "utf8")).toMatch(/MIT License/);
		for (const wanted of [
			"umami",
			"n8n",
			"grafana",
			"ghost",
			"minio",
			"vaultwarden",
			"adminer",
			"gitea-postgres",
		]) {
			expect(ids).toContain(wanted);
		}
	});

	it("lists metadata with the documented shape, sorted by name", () => {
		const list = listTemplates();
		for (const t of list) {
			expect(t).toEqual({
				id: expect.stringMatching(SLUG_RE),
				name: expect.any(String),
				description: expect.any(String),
				version: expect.any(String),
				tags: expect.any(Array),
				links: expect.any(Object),
				logo: expect.toSatisfy((l: string | null) => l === null || l.startsWith("data:image/")),
			});
		}
		const names = list.map((t) => t.name);
		expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
		expect(list.filter((t) => t.logo !== null).length).toBeGreaterThan(list.length / 2);
	});

	it("returns copies so callers cannot corrupt the catalog", () => {
		const first = listTemplates()[0];
		first?.tags.push("mutated");
		expect(listTemplates()[0]?.tags).not.toContain("mutated");
	});

	it("getTemplate returns the service layout, or null for an unknown id", () => {
		const umami = getTemplate("umami");
		expect(umami?.services.map((s) => s.name)).toEqual(["db", "umami"]);
		expect(umami?.services.find((s) => s.name === "umami")).toMatchObject({
			public: true,
			dependsOn: ["db"],
			ports: [3000],
		});
		expect(getTemplate("does-not-exist")).toBeNull();
	});

	it("vendor/<id> files match the generated runtime catalog", () => {
		const dirs = readdirSync(vendorDir, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name);
		expect(dirs.sort()).toEqual([...ids].sort());
		for (const id of dirs) {
			const meta = JSON.parse(readFileSync(join(vendorDir, id, "meta.json"), "utf8")) as {
				name: string;
				version: string;
			};
			const listed = listTemplates().find((t) => t.id === id);
			expect(listed?.name).toBe(meta.name);
			expect(listed?.version).toBe(meta.version);
		}
	});
});

describe.each(ids)("template %s", (id) => {
	const a = instantiateTemplate(id, options("A"));
	const b = instantiateTemplate(id, options("B"));

	it("produces specs that satisfy the schema with no policy errors", () => {
		expect(a.services.length).toBeGreaterThan(0);
		for (const { name, spec } of a.services) {
			expect(name).toMatch(SLUG_RE);
			const parsed = ServiceSpecSchema.safeParse(spec);
			expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
			if (!parsed.success) return;
			expect(hasErrors(evaluateServiceSpecPolicy(parsed.data))).toBe(false);
			expect(parsed.data.source.type).toBe("image");
			expect(parsed.data.nodeId).toBe("nod_test");
			expect(parsed.data.security.runAsUser).toBeGreaterThan(0);
		}
	});

	it("orders dependencies first and only depends on its own services", () => {
		const seen = new Set<string>();
		for (const s of a.services) {
			for (const d of s.dependsOn) expect(seen.has(d), `${s.name} before ${d}`).toBe(true);
			seen.add(s.name);
		}
	});

	it("keeps secrets out of plain env, args, command and health", () => {
		const secretNames = new Set(a.generatedSecrets.map((s) => s.name));
		// Values that change with the seed are the generated ones.
		const generatedValues = a.generatedSecrets
			.filter((s) => b.generatedSecrets.find((o) => o.name === s.name)?.value !== s.value)
			.map((s) => s.value);
		for (const { spec } of a.services) {
			for (const ref of spec.secretEnv ?? []) expect(secretNames.has(ref.secretName)).toBe(true);
			const plain = JSON.stringify([spec.env, spec.args, spec.command, spec.health]);
			for (const value of generatedValues) expect(plain).not.toContain(value);
			for (const [key, value] of Object.entries(spec.env ?? {})) {
				expect(
					isSecretEntry(key, { text: value, generated: false, origin: null }),
					`${key} must be a secret`,
				).toBe(false);
			}
		}
		for (const s of a.generatedSecrets) expect(s.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
	});

	it("is deterministic for a seed", () => {
		expect(instantiateTemplate(id, options("A"))).toEqual(a);
	});

	it("maps every domain to an exposed port of the same service", () => {
		for (const { spec } of a.services) {
			const exposed = new Set((spec.ports ?? []).map((p) => p.container));
			for (const d of spec.domains ?? []) expect(exposed.has(d.port)).toBe(true);
			expect(spec.exposure).toBe((spec.domains ?? []).length > 0 ? "public" : "internal");
		}
	});

	it("uses named volumes with unique names and recreate strategy", () => {
		for (const { spec } of a.services) {
			const names = (spec.volumes ?? []).map((v) => v.name);
			expect(new Set(names).size).toBe(names.length);
			if (names.length > 0) expect(spec.strategy?.type).toBe("recreate");
		}
	});
});

describe("instantiateTemplate options", () => {
	it("honours explicit domains by variable name and by service, and the base domain", () => {
		const byVariable = instantiateTemplate("n8n", {
			...options("d"),
			domains: { main_domain: "Flows.Example.com" },
		});
		const svc = byVariable.services[0]?.spec;
		expect(svc?.domains?.[0]?.host).toBe("flows.example.com");
		expect(svc?.env?.N8N_HOST).toBe("flows.example.com");
		expect(svc?.env?.WEBHOOK_URL).toBe("https://flows.example.com/");

		const byService = instantiateTemplate("n8n", {
			...options("d"),
			domains: { n8n: "other.example.com" },
		});
		expect(byService.services[0]?.spec.domains?.[0]?.host).toBe("other.example.com");

		const base = instantiateTemplate("n8n", { ...options("d"), baseDomain: "apps.example.org" });
		expect(base.services[0]?.spec.domains?.[0]?.host).toMatch(
			/^n8n-demo-[0-9a-f]{4}\.apps\.example\.org$/,
		);
		expect(instantiateTemplate("n8n", options("d")).services[0]?.spec.domains?.[0]?.host).toMatch(
			/\.localhost$/,
		);
	});

	it("rejects overrides that match no domain slot, listing the available ones", () => {
		expect(() =>
			instantiateTemplate("n8n", { ...options("d"), domains: { nope: "x.example.com" } }),
		).toThrow(/does not match.*main_domain/);
	});

	it("rejects invalid options", () => {
		expect(() => instantiateTemplate("nope", options("d"))).toThrow(TemplateNotFoundError);
		expect(() => instantiateTemplate("n8n", { ...options("d"), projectSlug: "Bad Slug" })).toThrow(
			/projectSlug/,
		);
		expect(() => instantiateTemplate("n8n", { ...options("d"), nodeId: "" })).toThrow(/nodeId/);
		expect(() => instantiateTemplate("n8n", { ...options("d"), baseDomain: "not a host" })).toThrow(
			/baseDomain/,
		);
		expect(() =>
			instantiateTemplate("n8n", { ...options("d"), domains: { main_domain: "bad host" } }),
		).toThrow(/hostname/);
	});

	it("renames services and rewrites host references with a name prefix", () => {
		const r = instantiateTemplate("umami", { ...options("p"), namePrefix: "web" });
		expect(r.services.map((s) => s.name)).toEqual(["web-db", "web-umami"]);
		expect(r.services[1]?.dependsOn).toEqual(["web-db"]);
		const url = r.generatedSecrets.find((s) => s.name.endsWith("DATABASE_URL"));
		expect(url?.value).toMatch(/@web-db:5432\/umami$/);
		expect(r.services[0]?.spec.env?.POSTGRES_USER).toBe("umami");
	});

	it("generates different secrets for different seeds", () => {
		const x = instantiateTemplate("umami", options("1")).generatedSecrets;
		const y = instantiateTemplate("umami", options("2")).generatedSecrets;
		expect(x.map((s) => s.name)).toEqual(y.map((s) => s.name));
		for (const [i, secret] of x.entries()) expect(secret.value).not.toBe(y[i]?.value);
	});

	it("uses one logical secret name per value across services", () => {
		const r = instantiateTemplate("keycloak", options("k"));
		const pg = r.services[0]?.spec.secretEnv?.find((e) => e.name === "POSTGRES_PASSWORD");
		const kc = r.services[1]?.spec.secretEnv?.find((e) => e.name === "KC_DB_PASSWORD");
		expect(pg?.secretName).toBe(kc?.secretName);
		const names = r.generatedSecrets.map((s) => s.name);
		expect(new Set(names).size).toBe(names.length);
	});

	it("sets known uids for images that need one", () => {
		const uid = (id: string, service: string) =>
			instantiateTemplate(id, options("u")).services.find((s) => s.name === service)?.spec.security;
		expect(uid("umami", "db")).toMatchObject({ runAsUser: 70, runAsGroup: 70 }); // postgres alpine
		expect(uid("keycloak", "postgres")).toMatchObject({ runAsUser: 999, runAsGroup: 999 });
		expect(uid("n8n", "n8n")).toMatchObject({ runAsUser: 1000 });
		expect(uid("grafana", "grafana")).toMatchObject({ runAsUser: 472 });
		expect(uid("vaultwarden", "vaultwarden")).toMatchObject({ runAsUser: 10001 });
	});
});
