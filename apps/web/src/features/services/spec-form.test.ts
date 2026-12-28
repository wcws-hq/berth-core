import { type DatabaseLinkPart, type ServiceSpec, ServiceSpecSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { parseDotenv } from "./env-parser";
import { diffSpecs } from "./spec-diff";
import {
	buildSpec,
	defaultSloForm,
	defaultSpecForm,
	formSignature,
	mergeEnvRows,
	newKv,
	newRid,
	type SpecForm,
	specToForm,
	suggestServiceName,
} from "./spec-form";

const NODE = "nod_dev";

function validForm(over: Partial<SpecForm> = {}): SpecForm {
	return { ...defaultSpecForm(NODE), image: "nginx:1.27", ...over };
}

const portRow = (container: string): SpecForm["ports"][number] => ({
	rid: newRid(),
	container,
	protocol: "tcp",
	publish: false,
	hostPort: "",
	bindAddress: "",
});

describe("buildSpec", () => {
	it("turns the default form with an image into a spec that passes the real schema", () => {
		const built = buildSpec(validForm());
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(ServiceSpecSchema.safeParse(built.spec).success).toBe(true);
		expect(built.spec.source).toEqual({ type: "image", image: "nginx:1.27" });
		expect(built.spec.replicas).toBe(1);
		expect(built.spec.health).toBeUndefined();
		expect(built.spec.command).toBeUndefined();
	});

	it("converts every section, dropping blank rows and optional empties", () => {
		const form = validForm({
			replicas: "3",
			exposure: "internal",
			command: "node\n\n server.js ",
			args: "--port\n8080",
			workdir: "/app",
			env: [newKv("LOG_LEVEL", "info"), newKv("", ""), newKv(" TZ ", "UTC")],
			secretEnv: [{ rid: newRid(), name: "DATABASE_URL", secretName: "prod-db-url" }],
			ports: [portRow("8080")],
			cpuMillis: "250",
			memoryMiB: "256",
			volumes: [{ rid: newRid(), name: "data", mountPath: "/var/lib/app", sizeGiB: "5" }],
			domains: [
				{
					rid: newRid(),
					host: "App.Example.com",
					port: "8080",
					path: "",
					https: true,
					certificateId: "",
					dnsProviderId: "",
				},
			],
			health: { ...defaultSpecForm().health, kind: "http", path: "/healthz", port: "8080" },
		});
		const built = buildSpec(form);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec).toMatchObject({
			replicas: 3,
			exposure: "internal",
			command: ["node", " server.js "],
			args: ["--port", "8080"],
			workdir: "/app",
			env: { LOG_LEVEL: "info", TZ: "UTC" },
			secretEnv: [{ name: "DATABASE_URL", secretName: "prod-db-url" }],
			ports: [{ container: 8080, protocol: "tcp" }],
			resources: { cpuMillis: 250, memoryMiB: 256 },
			volumes: [{ name: "data", mountPath: "/var/lib/app", sizeGiB: 5 }],
			domains: [{ host: "app.example.com", port: 8080, path: "/", https: true }],
			health: { type: "http", path: "/healthz", port: 8080 },
		});
	});

	it("round-trips a spec through the form without losing anything", () => {
		const first = buildSpec(
			validForm({
				sourceType: "git",
				repoUrl: "https://github.com/halloran-supply/storefront.git",
				ref: "release",
				buildType: "dockerfile",
				dockerfilePath: "deploy/Dockerfile",
				buildArgs: [newKv("NODE_VERSION", "22")],
				ports: [portRow("3000")],
				health: { ...defaultSpecForm().health, kind: "cmd", command: "pg_isready\n-U\napp" },
				strategy: {
					type: "canary",
					canaryPercent: "20",
					healthGateSec: "90",
					autoRollback: false,
					slo: defaultSloForm,
				},
				security: {
					...defaultSpecForm().security,
					capabilitiesAdd: ["NET_BIND_SERVICE"],
					readOnlyRootFilesystem: true,
				},
			}),
		);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		const second = buildSpec(specToForm(first.spec));
		expect(second).toEqual(first);
	});

	it("carries a database descriptor through an edit untouched", () => {
		const database = {
			engine: "postgres" as const,
			version: "16",
			databaseName: "app",
			username: "app",
		};
		const built = buildSpec({ ...validForm(), database });
		expect(built.ok && built.spec.database).toEqual(database);
	});

	it("reports a blank image, a missing node and non-numeric numbers on the right paths", () => {
		const built = buildSpec({
			...defaultSpecForm(""),
			replicas: "abc",
			ports: [portRow("")],
		});
		expect(built.ok).toBe(false);
		if (built.ok) return;
		const byPath = Object.fromEntries(built.issues.map((i) => [i.path, i.message]));
		expect(byPath["source.image"]).toBe("Required.");
		expect(byPath.nodeId).toBe("Required.");
		expect(byPath.replicas).toBe("Enter a number.");
		expect(byPath["ports.0.container"]).toBe("Required.");
		expect(built.issues.every((i) => i.origin === "form" && i.severity === "error")).toBe(true);
	});

	it("points record-key and value problems at the offending row", () => {
		const built = buildSpec(
			validForm({ env: [newKv("OK", "1"), newKv("bad-key", "x"), newKv("OK2", "y")] }),
		);
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.map((i) => i.path)).toContain("env.1.key");
	});

	it("flags duplicate variable names that a record would silently merge", () => {
		const built = buildSpec(
			validForm({
				env: [newKv("API_URL", "a"), newKv("API_URL", "b")],
				secretEnv: [{ rid: newRid(), name: "API_URL", secretName: "api-url" }],
			}),
		);
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.map((i) => i.path)).toEqual(["env.1.key", "secretEnv.0.name"]);
	});

	describe("database links", () => {
		const linkRow = (env: string, service: string, part: DatabaseLinkPart = "url") => ({
			rid: newRid(),
			env,
			service,
			part,
		});

		it("starts with no links and omits nothing from the spec", () => {
			expect(defaultSpecForm(NODE).databaseLinks).toEqual([]);
			const built = buildSpec(validForm());
			expect(built.ok && built.spec.databaseLinks).toEqual([]);
		});

		it("builds links with trimmed names and the chosen part", () => {
			const built = buildSpec(
				validForm({
					databaseLinks: [
						linkRow(" DATABASE_URL ", " orders "),
						linkRow("DB_HOST", "orders", "host"),
					],
				}),
			);
			expect(built.ok && built.spec.databaseLinks).toEqual([
				{ env: "DATABASE_URL", service: "orders", part: "url" },
				{ env: "DB_HOST", service: "orders", part: "host" },
			]);
		});

		it("round-trips through the form, and tolerates a stored spec that predates links", () => {
			const first = buildSpec(validForm({ databaseLinks: [linkRow("REDIS_URL", "cache")] }));
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			const again = buildSpec(specToForm(first.spec));
			expect(again.ok && again.spec).toEqual(first.spec);

			const { databaseLinks: _omitted, ...old } = first.spec;
			expect(specToForm(old as ServiceSpec).databaseLinks).toEqual([]);
		});

		it("flags a link whose variable another binding already sets", () => {
			const built = buildSpec(
				validForm({
					env: [newKv("DATABASE_URL", "x")],
					secretEnv: [{ rid: newRid(), name: "API_KEY", secretName: "api-key" }],
					databaseLinks: [linkRow("DATABASE_URL", "orders"), linkRow("API_KEY", "orders")],
				}),
			);
			expect(built.ok).toBe(false);
			if (built.ok) return;
			expect(built.issues.map((i) => i.path)).toEqual([
				"databaseLinks.0.env",
				"databaseLinks.1.env",
			]);
		});

		it("points a bad variable name or database name at the row", () => {
			const built = buildSpec(validForm({ databaseLinks: [linkRow("bad name", "Not A Slug")] }));
			expect(built.ok).toBe(false);
			if (built.ok) return;
			expect(built.issues.map((i) => i.path).sort()).toEqual([
				"databaseLinks.0.env",
				"databaseLinks.0.service",
			]);
		});

		it("shows an added link in the spec diff by its variable name", () => {
			const before = buildSpec(validForm());
			const after = buildSpec(validForm({ databaseLinks: [linkRow("DATABASE_URL", "orders")] }));
			expect(before.ok && after.ok).toBe(true);
			if (!before.ok || !after.ok) return;
			const diff = diffSpecs(before.spec, after.spec);
			expect(diff.map((d) => [d.section, d.path, d.kind])).toEqual([
				["databaseLinks", "databaseLinks[DATABASE_URL]", "added"],
			]);
		});
	});

	it("keeps `databaseLinks` rows out of the form signature ids", () => {
		const row = { rid: newRid(), env: "A", service: "orders", part: "url" as const };
		expect(formSignature(validForm({ databaseLinks: [row] }))).not.toContain(row.rid);
	});

	it("rejects a non-https repository and a parent-directory root on the git source", () => {
		const built = buildSpec(
			validForm({ sourceType: "git", repoUrl: "http://example.com/r.git", rootDir: "../x" }),
		);
		expect(built.ok).toBe(false);
		if (built.ok) return;
		const paths = built.issues.map((i) => i.path);
		expect(paths).toContain("source.repoUrl");
		expect(paths).toContain("source.rootDir");
	});

	describe("build target and watch paths", () => {
		const git = (over: Partial<SpecForm> = {}) =>
			validForm({ sourceType: "git", repoUrl: "https://github.com/acme/web.git", ...over });

		it("emits target and watchPaths only when set, and round-trips them", () => {
			const plain = buildSpec(git());
			expect(plain.ok).toBe(true);
			if (!plain.ok) return;
			expect(plain.spec.source).not.toHaveProperty("watchPaths");
			expect(plain.spec.source).toMatchObject({ build: { type: "dockerfile" } });
			expect(JSON.stringify(plain.spec.source)).not.toContain("target");

			const first = buildSpec(
				git({ buildTarget: " production ", watchPaths: "src/**\n\n  package.json  \r\n" }),
			);
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			expect(first.spec.source).toMatchObject({
				watchPaths: ["src/**", "package.json"],
				build: { type: "dockerfile", target: "production" },
			});
			const form = specToForm(first.spec);
			expect(form.buildTarget).toBe("production");
			expect(form.watchPaths).toBe("src/**\npackage.json");
			expect(buildSpec(form)).toEqual(first);
		});

		it("shows both changes in the spec diff", () => {
			const before = buildSpec(git());
			const after = buildSpec(git({ buildTarget: "prod", watchPaths: "src/**" }));
			if (!before.ok || !after.ok) throw new Error("expected valid specs");
			const paths = diffSpecs(before.spec, after.spec).map((e) => `${e.kind}:${e.path}`);
			expect(paths).toEqual(["added:source.build.target", "added:source.watchPaths"]);
		});

		it("rejects an invalid glob, an invalid target and more than 32 patterns", () => {
			const badGlob = buildSpec(git({ watchPaths: "src/**\n../etc" }));
			expect(badGlob.ok).toBe(false);
			if (!badGlob.ok) {
				expect(badGlob.issues.some((i) => i.path.startsWith("source.watchPaths"))).toBe(true);
			}
			const badTarget = buildSpec(git({ buildTarget: "-bad target" }));
			expect(badTarget.ok).toBe(false);
			if (!badTarget.ok) {
				expect(badTarget.issues.map((i) => i.path)).toContain("source.build.target");
			}
			const tooMany = buildSpec(
				git({ watchPaths: Array.from({ length: 33 }, (_, i) => `d${i}/**`).join("\n") }),
			);
			expect(tooMany.ok).toBe(false);
		});

		it("drops the target when the build type is not a Dockerfile", () => {
			const built = buildSpec(git({ buildTarget: "prod", buildType: "nixpacks" }));
			expect(built.ok).toBe(true);
			if (built.ok) expect(built.spec.source).toMatchObject({ build: { type: "nixpacks" } });
		});
	});
});

describe("formSignature", () => {
	it("ignores row ids but notices real edits", () => {
		const a = validForm({ env: [newKv("A", "1")] });
		const b = validForm({ env: [newKv("A", "1")] });
		expect(formSignature(a)).toBe(formSignature(b));
		expect(formSignature(a)).not.toBe(formSignature(validForm({ env: [newKv("A", "2")] })));
	});
});

describe("mergeEnvRows", () => {
	it("replaces existing keys in place, appends new ones and drops blank rows", () => {
		const rows = [newKv("A", "1"), newKv("", ""), newKv("B", "2")];
		const merged = mergeEnvRows(rows, [
			{ key: "B", value: "20" },
			{ key: "C", value: "3" },
		]);
		expect(merged.map((r) => [r.key, r.value])).toEqual([
			["A", "1"],
			["B", "20"],
			["C", "3"],
		]);
		expect(rows[2]?.value).toBe("2");
	});

	it("takes a parsed .env paste end to end", () => {
		const { entries } = parseDotenv("PORT=8080\nexport NODE_ENV=production\n# note\n");
		const merged = mergeEnvRows([], entries);
		expect(merged.map((r) => r.key)).toEqual(["PORT", "NODE_ENV"]);
	});
});

describe("suggestServiceName", () => {
	it("takes the last path segment without tag, digest or .git", () => {
		const img = (image: string) => suggestServiceName({ sourceType: "image", image, repoUrl: "" });
		expect(img("ghcr.io/halloran-supply/storefront-api:2.14.0")).toBe("storefront-api");
		expect(img("nginx")).toBe("nginx");
		expect(img("postgres@sha256:abc")).toBe("postgres");
		expect(img("")).toBe("");
		expect(
			suggestServiceName({
				sourceType: "git",
				image: "",
				repoUrl: "https://github.com/halloran-supply/Order_Worker.git",
			}),
		).toBe("order-worker");
	});
});

describe("wildcard and DNS provider domains", () => {
	const row = (over: Partial<SpecForm["domains"][number]>) => ({
		rid: newRid(),
		host: "*.shop.example.com",
		port: "8080",
		path: "/",
		https: true,
		certificateId: "",
		dnsProviderId: "",
		...over,
	});

	it("marks a *. host as a wildcard and carries the DNS provider", () => {
		const built = buildSpec(
			validForm({ ports: [portRow("8080")], domains: [row({ dnsProviderId: " dns_1 " })] }),
		);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.domains).toEqual([
			{
				host: "*.shop.example.com",
				port: 8080,
				path: "/",
				https: true,
				dnsProviderId: "dns_1",
				wildcard: true,
			},
		]);
		expect(specToForm(built.spec).domains[0]).toMatchObject({
			host: "*.shop.example.com",
			dnsProviderId: "dns_1",
		});
	});

	it("refuses a wildcard with neither a DNS provider nor a certificate, on the provider's path", () => {
		const built = buildSpec(validForm({ ports: [portRow("8080")], domains: [row({})] }));
		expect(built.ok).toBe(false);
		if (built.ok) return;
		expect(built.issues.some((i) => i.path === "domains.0.dnsProviderId")).toBe(true);
	});

	it("leaves a plain host without a wildcard flag or provider", () => {
		const built = buildSpec(
			validForm({ ports: [portRow("8080")], domains: [row({ host: "shop.example.com" })] }),
		);
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.domains[0]).toEqual({
			host: "shop.example.com",
			port: 8080,
			path: "/",
			https: true,
		});
	});
});

describe("traffic policy (strategy.slo)", () => {
	const row = (over: Partial<SpecForm["domains"][number]>) => ({
		rid: newRid(),
		host: "shop.example.com",
		port: "8080",
		path: "/",
		https: true,
		certificateId: "",
		dnsProviderId: "",
		...over,
	});
	const canary = (slo: Partial<typeof defaultSloForm>) => {
		const form = validForm({
			ports: [portRow("8080")],
			domains: [row({ host: "shop.example.com" })],
		});
		return buildSpec({
			...form,
			strategy: {
				...form.strategy,
				type: "canary",
				slo: { ...defaultSloForm, enabled: true, ...slo },
			},
		});
	};

	it("leaves slo out of the spec while the policy is off, so the time-gated canary is unchanged", () => {
		const form = validForm({ ports: [portRow("8080")] });
		const built = buildSpec({ ...form, strategy: { ...form.strategy, type: "canary" } });
		expect(built.ok).toBe(true);
		if (built.ok) expect(built.spec.strategy.slo).toBeUndefined();
	});

	it("builds the policy with its defaults and keeps empty optional thresholds out", () => {
		const built = canary({});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.spec.strategy.slo).toMatchObject({
			steps: [5, 25, 50],
			observeSec: 120,
			maxErrorRatePct: 2,
		});
		expect(built.spec.strategy.slo?.maxP95Ms).toBeUndefined();
	});

	it("round-trips through the form", () => {
		const built = canary({ steps: "10, 40", maxP95Ms: "250", onInsufficientTraffic: "rollback" });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		const again = specToForm(built.spec).strategy.slo;
		expect(again).toMatchObject({
			enabled: true,
			steps: "10, 40",
			maxP95Ms: "250",
			onInsufficientTraffic: "rollback",
		});
	});

	it("reports each bad field on its own path", () => {
		const paths = (slo: Partial<typeof defaultSloForm>) => {
			const built = canary(slo);
			return built.ok ? [] : built.issues.map((i) => i.path);
		};
		expect(paths({ steps: "50, 25" })).toContain("strategy.slo.steps.1");
		expect(paths({ steps: "0" })).toContain("strategy.slo.steps.0");
		expect(paths({ observeSec: "10" })).toContain("strategy.slo.observeSec");
		expect(paths({ maxErrorRatePct: "abc" })).toContain("strategy.slo.maxErrorRatePct");
	});
});
