import { describe, expect, it } from "vitest";
import {
	ALL_PERMISSIONS,
	AppError,
	can,
	canonicalize,
	DesiredWorkloadSpecSchema,
	evaluateServiceSpecPolicy,
	evaluateWorkloadPolicy,
	hasErrors,
	imageRegistryHost,
	isLocalImage,
	LOCAL_IMAGE_PREFIX,
	newId,
	normalizeRegistryHost,
	OpSchema,
	permissionsForBuiltinRole,
	registryMatchesImage,
	SAFE_ROUTE_PATH_RE,
	ServiceSpecSchema,
} from "../src";

const baseSpec = () =>
	ServiceSpecSchema.parse({
		source: { type: "image", image: "nginxinc/nginx-unprivileged:1.27" },
		nodeId: "nod_1",
		ports: [{ container: 8080 }],
	});

describe("canonicalize", () => {
	it("is independent of key order and drops undefined", () => {
		expect(canonicalize({ b: 1, a: { d: undefined, c: [3, { z: 1, y: 2 }] } })).toBe(
			canonicalize({ a: { c: [3, { y: 2, z: 1 }] }, b: 1 }),
		);
	});
	it("rejects non-finite numbers", () => {
		expect(() => canonicalize({ a: Number.NaN })).toThrow();
	});
});

describe("ServiceSpecSchema", () => {
	it("applies secure defaults", () => {
		const s = baseSpec();
		expect(s.security).toMatchObject({
			profile: "restricted",
			runAsUser: 10001,
			allowPrivilegeEscalation: false,
		});
		expect(s.resources).toEqual({ cpuMillis: 500, memoryMiB: 512 });
	});
	it("rejects non-https git URLs", () => {
		expect(() =>
			ServiceSpecSchema.parse({
				source: { type: "git", repoUrl: "http://example.com/a.git" },
				nodeId: "n",
			}),
		).toThrow();
	});
	it("rejects traversal in volume paths", () => {
		expect(() =>
			ServiceSpecSchema.parse({
				source: { type: "image", image: "redis:7" },
				nodeId: "n",
				volumes: [{ name: "d", mountPath: "/data/../etc" }],
			}),
		).toThrow();
	});
});

describe("database links in ServiceSpecSchema", () => {
	const withLinks = (over: Record<string, unknown>) =>
		ServiceSpecSchema.safeParse({
			source: { type: "image", image: "nginxinc/nginx-unprivileged:1.27" },
			nodeId: "nod_1",
			...over,
		});

	it("defaults to no links and the url part", () => {
		expect(baseSpec().databaseLinks).toEqual([]);
		const ok = withLinks({ databaseLinks: [{ env: "DATABASE_URL", service: "orders" }] });
		expect(ok.success && ok.data.databaseLinks).toEqual([
			{ env: "DATABASE_URL", service: "orders", part: "url" },
		]);
	});
	it("accepts every part", () => {
		for (const part of ["url", "host", "port", "username", "password", "database"]) {
			expect(withLinks({ databaseLinks: [{ env: "X", service: "orders", part }] }).success).toBe(
				true,
			);
		}
		expect(
			withLinks({ databaseLinks: [{ env: "X", service: "orders", part: "root" }] }).success,
		).toBe(false);
	});
	it("refuses a bad variable name, a bad service name and more than 16 links", () => {
		expect(withLinks({ databaseLinks: [{ env: "bad name", service: "orders" }] }).success).toBe(
			false,
		);
		expect(withLinks({ databaseLinks: [{ env: "X", service: "Not A Slug" }] }).success).toBe(false);
		const many = Array.from({ length: 17 }, (_, i) => ({ env: `V${i}`, service: "orders" }));
		expect(withLinks({ databaseLinks: many }).success).toBe(false);
	});
	it("refuses a variable name set twice across env, secretEnv and links", () => {
		const clash = (over: Record<string, unknown>) => {
			const r = withLinks(over);
			return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
		};
		expect(
			clash({ env: { DATABASE_URL: "x" }, databaseLinks: [{ env: "DATABASE_URL", service: "o" }] }),
		).toEqual(["databaseLinks.0.env"]);
		expect(
			clash({
				secretEnv: [{ name: "DATABASE_URL", secretName: "s" }],
				databaseLinks: [{ env: "DATABASE_URL", service: "o" }],
			}),
		).toEqual(["databaseLinks.0.env"]);
		expect(
			clash({
				databaseLinks: [
					{ env: "A", service: "o" },
					{ env: "A", service: "p", part: "host" },
				],
			}),
		).toEqual(["databaseLinks.1.env"]);
		expect(clash({ env: { A: "x" }, secretEnv: [{ name: "A", secretName: "s" }] })).toEqual([
			"secretEnv.0.name",
		]);
	});
	it("refuses links on a database service", () => {
		const r = withLinks({
			database: { engine: "postgres", version: "16", databaseName: "app", username: "app" },
			databaseLinks: [{ env: "X", service: "other" }],
		});
		expect(r.success).toBe(false);
		expect(!r.success && r.error.issues.map((i) => i.path.join("."))).toEqual(["databaseLinks"]);
	});
	it("flags a forbidden variable name in a link", () => {
		const spec = baseSpec();
		const v = evaluateServiceSpecPolicy({
			...spec,
			databaseLinks: [{ env: "LD_PRELOAD", service: "orders", part: "url" }],
		});
		expect(v.find((x) => x.path === "databaseLinks.0.env")?.code).toBe("ENV_FORBIDDEN_KEY");
	});
	it("is not part of the workload a node receives", () => {
		expect(Object.keys(DesiredWorkloadSpecSchema.shape)).not.toContain("databaseLinks");
	});
});

describe("database link hash", () => {
	it("changes the canonical form when a link is added", () => {
		const a = baseSpec();
		const b = ServiceSpecSchema.parse({
			...a,
			databaseLinks: [{ env: "DATABASE_URL", service: "orders" }],
		});
		expect(canonicalize(a)).not.toBe(canonicalize(b));
	});
});

describe("policy", () => {
	it("passes a clean spec", () => {
		expect(hasErrors(evaluateServiceSpecPolicy(baseSpec()))).toBe(false);
	});
	it("blocks docker socket and runtime dirs", () => {
		const s = ServiceSpecSchema.parse({
			source: { type: "image", image: "redis:7" },
			nodeId: "n",
			volumes: [{ name: "sock", mountPath: "/var/run/docker.sock" }],
		});
		expect(evaluateServiceSpecPolicy(s).map((v) => v.code)).toContain("VOLUME_FORBIDDEN_PATH");
	});
	it("blocks forbidden env keys and flags secret-looking ones", () => {
		const s = ServiceSpecSchema.parse({
			source: { type: "image", image: "redis:7" },
			nodeId: "n",
			env: { LD_PRELOAD: "/x.so", DB_PASSWORD: "hunter2" },
		});
		const codes = evaluateServiceSpecPolicy(s).map((v) => v.code);
		expect(codes).toContain("ENV_FORBIDDEN_KEY");
		expect(codes).toContain("ENV_LOOKS_SECRET");
	});
	it("denies images outside the registry allowlist", () => {
		const v = evaluateServiceSpecPolicy(baseSpec(), { allowedRegistries: ["ghcr.io"] });
		expect(v.map((x) => x.code)).toContain("IMAGE_REGISTRY_DENIED");
	});
	it("requires domains to target an exposed port", () => {
		const s = ServiceSpecSchema.parse({
			source: { type: "image", image: "redis:7" },
			nodeId: "n",
			ports: [{ container: 80 }],
			domains: [{ host: "app.example.com", port: 9000 }],
		});
		expect(evaluateServiceSpecPolicy(s).map((v) => v.code)).toContain("DOMAIN_PORT_NOT_EXPOSED");
	});
	it("denies baseline profile and extra capabilities under restricted", () => {
		const s = ServiceSpecSchema.parse({
			source: { type: "image", image: "redis:7" },
			nodeId: "n",
			security: { profile: "restricted", capabilitiesAdd: ["CHOWN"] },
		});
		expect(evaluateServiceSpecPolicy(s).map((v) => v.code)).toContain("CAPABILITY_DENIED");
		const b = ServiceSpecSchema.parse({
			source: { type: "image", image: "redis:7" },
			nodeId: "n",
			security: { profile: "baseline" },
		});
		expect(evaluateServiceSpecPolicy(b).map((v) => v.code)).toContain("PROFILE_BASELINE_DENIED");
		expect(hasErrors(evaluateServiceSpecPolicy(b, { allowBaselineProfile: true }))).toBe(false);
	});
	it("parses registry hosts", () => {
		expect(imageRegistryHost("nginx:1")).toBe("docker.io");
		expect(imageRegistryHost("ghcr.io/a/b:1")).toBe("ghcr.io");
		expect(imageRegistryHost("localhost:5001/a:1")).toBe("localhost:5001");
		expect(imageRegistryHost("bitnami/redis:7")).toBe("docker.io");
	});
});

describe("local images", () => {
	it("recognises only names under the local prefix", () => {
		expect(isLocalImage(`${LOCAL_IMAGE_PREFIX}acme/shop-prod-web:r1-abcd1234`)).toBe(true);
		expect(isLocalImage("localhost/wcws-local")).toBe(false);
		expect(isLocalImage("localhost:5001/wcws-local/a:1")).toBe(false);
		expect(isLocalImage("ghcr.io/localhost/wcws-local/a:1")).toBe(false);
		expect(isLocalImage("nginx:1")).toBe(false);
	});
	it("keeps users from naming one as an image source", () => {
		const parsed = ServiceSpecSchema.safeParse({
			source: { type: "image", image: `${LOCAL_IMAGE_PREFIX}other-org/app:r1` },
			nodeId: "nod_1",
			ports: [{ container: 8080 }],
		});
		expect(parsed.success).toBe(false);
	});
	it("is outside the registry allowlist, which is about where images are pulled from", () => {
		const image = `${LOCAL_IMAGE_PREFIX}acme/shop-prod-web:r1-abcd1234`;
		const { source: _source, nodeId: _nodeId, ...spec } = baseSpec();
		const violations = evaluateWorkloadPolicy({ image, spec }, { allowedRegistries: ["ghcr.io"] });
		expect(violations.map((v) => v.code)).not.toContain("IMAGE_REGISTRY_DENIED");
		const remote = evaluateWorkloadPolicy(
			{ image: "quay.io/a/b:1", spec },
			{ allowedRegistries: ["ghcr.io"] },
		);
		expect(remote.map((v) => v.code)).toContain("IMAGE_REGISTRY_DENIED");
	});
});

describe("permissions", () => {
	it("viewer cannot read secrets or audit; developer cannot open a terminal", () => {
		const viewer = permissionsForBuiltinRole("viewer");
		const dev = permissionsForBuiltinRole("developer");
		expect(viewer && can(viewer, "secret", "read")).toBe(false);
		expect(viewer && can(viewer, "service", "read")).toBe(true);
		expect(dev && can(dev, "terminal", "exec")).toBe(false);
		expect(dev && can(dev, "service", "deploy")).toBe(true);
	});
	it("owner has every permission, admin lacks org delete", () => {
		expect(permissionsForBuiltinRole("owner")?.size).toBe(ALL_PERMISSIONS.length);
		const admin = permissionsForBuiltinRole("admin");
		expect(admin && can(admin, "organization", "delete")).toBe(false);
		expect(permissionsForBuiltinRole("custom")).toBeNull();
	});
});

describe("protocol and helpers", () => {
	it("rejects unknown ops", () => {
		expect(OpSchema.safeParse({ kind: "shell.exec", cmd: "ls" }).success).toBe(false);
	});
	it("generates unique prefixed ids", () => {
		const a = newId("svc");
		expect(a).toMatch(/^svc_[0-9a-z]{20}$/);
		expect(newId("svc")).not.toBe(a);
	});
	it("maps AppError codes to http status", () => {
		expect(new AppError("FORBIDDEN", "no").httpStatus).toBe(403);
	});
});

describe("domain path", () => {
	const parse = (path: string) =>
		ServiceSpecSchema.safeParse({
			source: { type: "image", image: "redis:7" },
			nodeId: "n",
			domains: [{ host: "a.example.com", port: 80, path }],
		});
	it("accepts ordinary route paths", () => {
		for (const p of ["/", "/api/v1", "/a-b_c.d~e/%20x", "/x:y@z"]) {
			expect(parse(p).success, p).toBe(true);
			expect(SAFE_ROUTE_PATH_RE.test(p)).toBe(true);
		}
	});
	it("rejects characters that could break out of a Traefik rule", () => {
		for (const p of [
			"/a`) || Host(`evil.com",
			"/a'b",
			'/a"b',
			"/a(b)",
			"/a b",
			"/a\tb",
			"/a|b",
			"/a&b",
			"/a\\b",
			"no-slash",
		]) {
			expect(parse(p).success, p).toBe(false);
		}
	});
});

describe("registry host binding helpers", () => {
	it("folds Docker Hub aliases and the default https port", () => {
		expect(normalizeRegistryHost("Registry-1.Docker.io")).toBe("docker.io");
		expect(normalizeRegistryHost("index.docker.io")).toBe("docker.io");
		expect(normalizeRegistryHost("ghcr.io:443")).toBe("ghcr.io");
		expect(normalizeRegistryHost("localhost:5001")).toBe("localhost:5001");
	});
	it("matches an image only against its own registry", () => {
		expect(registryMatchesImage("registry-1.docker.io", "nginx:1")).toBe(true);
		expect(registryMatchesImage("ghcr.io", "ghcr.io/a/b:1")).toBe(true);
		expect(registryMatchesImage("ghcr.io", "attacker.tld/x:1")).toBe(false);
		expect(registryMatchesImage("localhost:5001", "localhost:5002/a:1")).toBe(false);
	});
});

describe("secretEnv policy", () => {
	it("rejects forbidden secret env names", () => {
		const spec = ServiceSpecSchema.parse({
			source: { type: "image", image: "redis:7.2" },
			nodeId: "n",
			secretEnv: [{ name: "LD_PRELOAD", secretName: "x" }],
		});
		const v = evaluateServiceSpecPolicy(spec);
		expect(v.find((x) => x.path === "secretEnv.0.name")?.code).toBe("ENV_FORBIDDEN_KEY");
	});
});
