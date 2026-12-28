import { LABELS, scopeName } from "@wcws/runtime";
import { AppError, DesiredWorkloadSchema, REDIRECT_ROUTER_PRIORITY } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import type { Kind } from "../src/api";
import type { Ctx } from "../src/context";
import { validateWorkload } from "../src/deploy";
import { applyService, pruneSuperseded } from "../src/ensure";
import { buildConfigObjects } from "../src/manifests/config";
import {
	buildBasicAuthMiddleware,
	buildBasicAuthSecret,
	buildIngresses,
	buildRedirectIngresses,
	buildRedirectRuleMiddlewares,
	buildTlsSecrets,
	buildWeightedRouting,
	routingMiddlewares,
} from "../src/manifests/routing";
import {
	buildDeployment,
	buildPublishedPolicy,
	buildPublishedService,
} from "../src/manifests/workload";
import { ANNOTATIONS, OBJECT_KIND_LABEL } from "../src/names";

const HASH = `$2b$10$${"a".repeat(53)}`;
const CERT = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
const KEY = "-----BEGIN PRIVATE KEY-----\nBBBB\n-----END PRIVATE KEY-----\n";
const ANN = "traefik.ingress.kubernetes.io";
const ns = scopeName({ orgSlug: "acme", projectSlug: "shop", environmentSlug: "prod" });

function desired(spec: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
	return DesiredWorkloadSchema.parse({
		workloadId: "svc_abc123",
		revisionId: "rev_1",
		orgSlug: "acme",
		projectSlug: "shop",
		environmentSlug: "prod",
		name: "api",
		image: "registry.example/api:1.2.3",
		spec: { replicas: 1, ports: [{ container: 8080 }], ...spec },
		...extra,
	});
}

const opts = {
	name: "api",
	replicas: 1,
	strategy: "RollingUpdate" as const,
	hasEnvSecret: false,
	hasPullSecret: false,
	progressDeadlineSeconds: 300,
};

const allowPublish = { allowPublishedPorts: true, allowAllInterfaces: true };

function message(fn: () => unknown): string {
	try {
		fn();
	} catch (e) {
		return e instanceof AppError ? `${e.code}: ${e.message}` : String(e);
	}
	return "";
}

describe("redirect middlewares", () => {
	const mw = (redirects: unknown[], wwwRedirect = "none", domains: unknown[] = []) =>
		buildRedirectRuleMiddlewares(
			desired({
				redirects,
				wwwRedirect,
				domains: [{ host: "app.example.com", port: 8080, https: true }, ...domains],
			}),
		);

	it("builds a regex only from escaped literals and picks 301 or 302", () => {
		const [permanent, temporary] = mw([
			{ fromHost: "app.example.com", fromPath: "/a.b+c$d*", toUrl: "https://new.example.com/x" },
			{ fromHost: "app.example.com", toUrl: "https://new.example.com/", permanent: false },
		]);
		expect(permanent?.kind).toBe("Middleware");
		expect(permanent?.metadata.name).toBe("api-redirect-0");
		expect(permanent?.spec).toEqual({
			redirectRegex: {
				regex: "^https?://[^/]+/a\\.b\\+c\\$d\\*(.*)$",
				replacement: "https://new.example.com/x",
				permanent: true,
			},
		});
		expect(temporary?.spec).toEqual({
			redirectRegex: {
				regex: "^https?://[^/]+(.*)$",
				replacement: "https://new.example.com/",
				permanent: false,
			},
		});
	});

	it("appends the rest of the path with preservePath, without a doubled slash", () => {
		const [m] = mw([
			{
				fromHost: "app.example.com",
				fromPath: "/old/",
				toUrl: "https://new.example.com/base/",
				preservePath: true,
			},
		]);
		expect(m?.spec).toEqual({
			redirectRegex: {
				regex: "^https?://[^/]+/old(.*)$",
				replacement: "https://new.example.com/base$" + "{1}",
				permanent: true,
			},
		});
	});

	it("generates the www rule from wwwRedirect", () => {
		const [m] = mw([], "to-root", [{ host: "www.example.org", port: 8080 }]);
		expect(m?.spec).toMatchObject({
			redirectRegex: {
				regex: "^https?://[^/]+(.*)$",
				replacement: "https://app.example.com$" + "{1}",
				permanent: true,
			},
		});
		expect(
			buildRedirectRuleMiddlewares(desired({ domains: [{ host: "app.example.com", port: 8080 }] })),
		).toEqual([]);
	});

	it("refuses a target that is not an allowed URL", () => {
		const d = desired({ domains: [{ host: "app.example.com", port: 8080 }] });
		const bad = {
			...d,
			spec: {
				...d.spec,
				redirects: [
					{
						fromHost: "app.example.com",
						toUrl: "https://x.example/$1",
						permanent: true,
						preservePath: false,
					},
				],
			},
		};
		expect(message(() => buildRedirectRuleMiddlewares(bad))).toContain("BAD_REQUEST");
	});

	it("routes redirects through their own high priority Ingresses without basic auth", () => {
		const d = desired(
			{
				domains: [{ host: "app.example.com", port: 9000, https: true }],
				redirects: [
					{ fromHost: "app.example.com", fromPath: "/old", toUrl: "https://new.example.com/" },
				],
			},
			{ basicAuth: { users: [{ username: "ann", hash: HASH }] } },
		);
		const ingresses = buildRedirectIngresses(d, "api", { certResolver: "le" });
		expect(ingresses.map((i) => i.metadata?.name)).toEqual(["api-r0-tls", "api-r0"]);
		for (const i of ingresses) {
			expect(i.metadata?.annotations?.[`${ANN}/router.priority`]).toBe(
				String(REDIRECT_ROUTER_PRIORITY),
			);
			expect(i.metadata?.annotations?.[`${ANN}/router.middlewares`]).toBe(
				`${ns}-api-redirect-0@kubernetescrd`,
			);
			expect(i.spec?.rules?.[0]?.http?.paths[0]).toMatchObject({
				path: "/old",
				backend: { service: { name: "api", port: { number: 9000 } } },
			});
		}
		expect(ingresses[0]?.metadata?.annotations?.[`${ANN}/router.entrypoints`]).toBe("websecure");
		expect(ingresses[0]?.spec?.tls).toEqual([{ hosts: ["app.example.com"] }]);
		expect(ingresses[1]?.metadata?.annotations?.[`${ANN}/router.entrypoints`]).toBe("web");
		expect(ingresses[1]?.spec?.tls).toBeUndefined();
	});

	it("only emits a web Ingress for a plain http source and nothing for internal workloads", () => {
		const base = {
			domains: [{ host: "app.example.com", port: 8080, https: false }],
			redirects: [{ toUrl: "http://b.example.com/" }],
		};
		expect(buildRedirectIngresses(desired(base), "api").map((i) => i.metadata?.name)).toEqual([
			"api-r0",
		]);
		expect(buildRedirectIngresses(desired({ ...base, exposure: "internal" }), "api")).toEqual([]);
	});

	it("outranks canary routes and gets no basic auth", () => {
		const d = desired(
			{
				domains: [{ host: "app.example.com", port: 8080, https: true }],
				redirects: [
					{ fromHost: "app.example.com", fromPath: "/old", toUrl: "https://n.example.com/" },
				],
			},
			{ basicAuth: { users: [{ username: "ann", hash: HASH }] } },
		);
		const { routes } = buildWeightedRouting(d, 20);
		const redirect = routes.filter((r) => r.metadata.name?.startsWith("api-r"));
		expect(redirect.map((r) => r.metadata.name)).toEqual(["api-r0-tls", "api-r0"]);
		for (const r of redirect) {
			expect(r.spec).toMatchObject({
				routes: [
					{
						match: "Host(`app.example.com`) && PathPrefix(`/old`)",
						priority: 1_000_001,
						middlewares: [{ name: "api-redirect-0" }],
						services: [{ name: "api", kind: "Service", port: 8080 }],
					},
				],
			});
		}
		const domainRoutes = routes.filter((r) => !r.metadata.name?.startsWith("api-r"));
		for (const r of domainRoutes) {
			expect(JSON.stringify(r.spec)).toContain('{"name":"api-basic-auth"}');
		}
	});
});

describe("basic auth", () => {
	const d = desired(
		{
			domains: [
				{ host: "a.example.com", port: 8080, https: true },
				{ host: "b.example.com", port: 8080, https: false },
			],
		},
		{
			basicAuth: {
				users: [
					{ username: "ann", hash: HASH },
					{ username: "bob", hash: HASH },
				],
			},
		},
	);

	it("stores htpasswd lines in an Opaque Secret under users", () => {
		const secret = buildBasicAuthSecret(d);
		expect(secret?.type).toBe("Opaque");
		expect(secret?.metadata?.name).toBe("api-basic-auth");
		expect(secret?.metadata?.labels?.[OBJECT_KIND_LABEL]).toBe("basic-auth");
		expect(Buffer.from(secret?.data?.users ?? "", "base64").toString()).toBe(
			`ann:${HASH}\nbob:${HASH}\n`,
		);
	});

	it("builds a basicAuth Middleware referencing that Secret and no Secret without public domains", () => {
		expect(buildBasicAuthMiddleware(d)?.spec).toEqual({ basicAuth: { secret: "api-basic-auth" } });
		const internal = { ...d, spec: { ...d.spec, exposure: "internal" as const } };
		expect(buildBasicAuthSecret(internal)).toBeUndefined();
		expect(routingMiddlewares(internal)).toEqual([]);
	});

	it("is wired into every domain Ingress, after the https redirect", () => {
		const key = `${ANN}/router.middlewares`;
		const [tls, web, plain] = buildIngresses(d, "api");
		const auth = `${ns}-api-basic-auth@kubernetescrd`;
		expect(tls?.metadata?.annotations?.[key]).toBe(auth);
		expect(web?.metadata?.annotations?.[key]).toBe(
			`${ns}-api-redirect-https@kubernetescrd,${auth}`,
		);
		expect(plain?.metadata?.annotations?.[key]).toBe(auth);
	});

	it("is wired into the canary IngressRoutes", () => {
		const { routes } = buildWeightedRouting(d, 10);
		expect(routes.map((r) => r.spec)).toMatchObject([
			{ routes: [{ middlewares: [{ name: "api-basic-auth" }] }] },
			{ routes: [{ middlewares: [{ name: "api-redirect-https" }, { name: "api-basic-auth" }] }] },
			{ routes: [{ middlewares: [{ name: "api-basic-auth" }] }] },
		]);
	});

	it("refuses a malformed hash without echoing it", () => {
		const bad = { ...d, basicAuth: { users: [{ username: "ann", hash: "not-a-hash-secret" }] } };
		const msg = message(() => buildBasicAuthSecret(bad));
		expect(msg).toContain("BAD_REQUEST");
		expect(msg).not.toContain("not-a-hash-secret");
	});
});

describe("custom certificates", () => {
	const d = desired(
		{
			domains: [
				{ host: "a.example.com", port: 8080, https: true, certificateId: "cert_1" },
				{ host: "b.example.com", port: 8080 },
			],
		},
		{ certificates: [{ id: "cert_1", certificatePem: CERT, privateKeyPem: KEY }] },
	);

	it("creates one kubernetes.io/tls Secret per referenced certificate", () => {
		const [secret, ...rest] = buildTlsSecrets(d);
		expect(rest).toEqual([]);
		expect(secret?.type).toBe("kubernetes.io/tls");
		expect(secret?.metadata?.labels?.[OBJECT_KIND_LABEL]).toBe("tls");
		expect(Buffer.from(secret?.data?.["tls.crt"] ?? "", "base64").toString()).toBe(CERT);
		expect(Buffer.from(secret?.data?.["tls.key"] ?? "", "base64").toString()).toBe(KEY);
		expect(secret?.metadata?.name).toMatch(/^api-tls-[0-9a-f]{10}$/);
	});

	it("references the Secret from the TLS Ingress instead of the resolver", () => {
		const [tls, , other] = buildIngresses(d, "api", { certResolver: "le" });
		const name = buildTlsSecrets(d)[0]?.metadata?.name;
		expect(tls?.spec?.tls).toEqual([{ hosts: ["a.example.com"], secretName: name }]);
		expect(tls?.metadata?.annotations?.[`${ANN}/router.tls.certresolver`]).toBeUndefined();
		expect(tls?.metadata?.annotations?.[`${ANN}/router.tls`]).toBe("true");
		// The other domain has no certificate and keeps the resolver.
		expect(other?.metadata?.annotations?.[`${ANN}/router.tls.certresolver`]).toBe("le");
		const { routes } = buildWeightedRouting(d, 10, { certResolver: "le" });
		expect(routes[0]?.spec).toMatchObject({ tls: { secretName: name } });
	});

	it("uses the certificate of the target host for a generated www rule", () => {
		const www = desired(
			{
				domains: [{ host: "example.org", port: 8080, certificateId: "cert_1" }],
				wwwRedirect: "to-root",
			},
			{ certificates: [{ id: "cert_1", certificatePem: CERT, privateKeyPem: KEY }] },
		);
		const secure = buildRedirectIngresses(www, "api")[0];
		expect(secure?.spec?.tls).toEqual([
			{ hosts: ["www.example.org"], secretName: buildTlsSecrets(www)[0]?.metadata?.name },
		]);
	});

	it("refuses a certificate that was not delivered or sits on a plain domain", () => {
		const missing = { ...d, certificates: [] };
		expect(message(() => buildTlsSecrets(missing))).toContain("BAD_REQUEST");
		expect(message(() => buildIngresses(missing, "api"))).toContain("BAD_REQUEST");
		const plain = desired(
			{ domains: [{ host: "a.example.com", port: 8080, https: false, certificateId: "cert_1" }] },
			{ certificates: d.certificates },
		);
		expect(message(() => buildTlsSecrets(plain))).toContain("BAD_REQUEST");
	});
});

describe("published ports", () => {
	const spec = (publish: unknown, protocol = "tcp") => ({
		ports: [{ container: 8080, protocol, publish }],
	});
	const build = (
		publish: unknown,
		policy: Record<string, boolean> = allowPublish,
		protocol = "tcp",
	) => desired(spec(publish, protocol), { publishPolicy: policy });

	it("builds a NodePort Service on the active deployment with nodePort = hostPort", () => {
		const svc = buildPublishedService(build({ hostPort: 30080 }), "api-blue");
		expect(svc?.metadata?.name).toBe("api-published");
		expect(svc?.spec).toMatchObject({
			type: "NodePort",
			selector: { [LABELS.workloadId]: "svc_abc123", "wcws.io/deployment": "api-blue" },
			ports: [{ name: "tcp-8080", port: 8080, targetPort: 8080, nodePort: 30080, protocol: "TCP" }],
		});
		const udp = buildPublishedService(build({ hostPort: 31000 }, allowPublish, "udp"), "api");
		expect(udp?.spec?.ports?.[0]).toMatchObject({ protocol: "UDP", nodePort: 31000 });
	});

	it("admits the published container ports in a NetworkPolicy", () => {
		expect(buildPublishedPolicy(build({ hostPort: 30080 }))?.spec).toEqual({
			podSelector: { matchLabels: { [LABELS.workloadId]: "svc_abc123" } },
			policyTypes: ["Ingress"],
			ingress: [{ ports: [{ protocol: "TCP", port: 8080 }] }],
		});
	});

	it("builds nothing without published ports", () => {
		expect(buildPublishedService(desired(), "api")).toBeUndefined();
		expect(buildPublishedPolicy(desired())).toBeUndefined();
	});

	it("refuses ports outside the NodePort range", () => {
		for (const hostPort of [29_999, 32_768, 8080]) {
			expect(message(() => buildPublishedService(build({ hostPort }), "api"))).toContain(
				"BAD_REQUEST",
			);
		}
		expect(buildPublishedService(build({ hostPort: 30_000 }), "api")).toBeDefined();
		expect(buildPublishedService(build({ hostPort: 32_767 }), "api")).toBeDefined();
	});

	it("refuses without allowAllInterfaces and without allowPublishedPorts", () => {
		const loopback = build(
			{ hostPort: 30080 },
			{ allowPublishedPorts: true, allowAllInterfaces: false },
		);
		expect(message(() => buildPublishedService(loopback, "api"))).toContain("all interfaces");
		const none = build({ hostPort: 30080 }, {});
		expect(message(() => buildPublishedService(none, "api"))).toContain("BAD_REQUEST");
	});
});

describe("config mounts", () => {
	const mount = (files: unknown[], mountPath = "/etc/app") => ({
		configMounts: [{ mountPath, files }],
	});
	const plain = (content = "a=1") => mount([{ name: "app.conf", content, secret: false }]);

	it("uses a ConfigMap for plain files and a Secret when any file is secret", () => {
		const [cm] = buildConfigObjects(desired(plain()));
		expect(cm?.kind).toBe("ConfigMap");
		expect(cm?.object).toMatchObject({ data: { "app.conf": "a=1" } });
		const mixed = buildConfigObjects(
			desired(
				mount([
					{ name: "app.conf", content: "a=1", secret: false },
					{ name: "key.pem", content: "TOPSECRET", secret: true },
				]),
			),
		)[0];
		if (mixed?.kind !== "Secret") throw new Error("expected a Secret");
		expect(mixed.object.type).toBe("Opaque");
		expect(Buffer.from(mixed.object.data?.["key.pem"] ?? "", "base64").toString()).toBe(
			"TOPSECRET",
		);
		expect(JSON.stringify(mixed.object.metadata)).not.toContain("TOPSECRET");
	});

	it("names objects with a content hash that changes with content", () => {
		const name = (c: string) => buildConfigObjects(desired(plain(c)))[0]?.object.metadata?.name;
		expect(name("a=1")).toMatch(/^api-cfg-0-[0-9a-f]{12}$/);
		expect(name("a=1")).toBe(name("a=1"));
		expect(name("a=2")).not.toBe(name("a=1"));
	});

	it("mounts read-only from the hashed object with mode 0440 and an fsGroup", () => {
		const d = desired(plain());
		const dep = buildDeployment(d, opts);
		const objectName = buildConfigObjects(d)[0]?.object.metadata?.name;
		expect(dep.spec?.template.spec?.containers[0]?.volumeMounts).toEqual([
			{ name: "wcws-cfg-0", mountPath: "/etc/app", readOnly: true },
		]);
		expect(dep.spec?.template.spec?.volumes).toEqual([
			{ name: "wcws-cfg-0", configMap: { name: objectName, defaultMode: 0o440 } },
		]);
		expect(dep.spec?.template.spec?.securityContext?.fsGroup).toBe(10001);
		const secret = buildDeployment(
			desired(mount([{ name: "k", content: "v", secret: true }])),
			opts,
		);
		expect(secret.spec?.template.spec?.volumes?.[0]).toMatchObject({
			secret: { defaultMode: 0o440 },
		});
	});

	it("changes the pod annotation with content so pods roll, and carries none without mounts", () => {
		const annotation = (c: string) =>
			buildDeployment(desired(plain(c)), opts).spec?.template.metadata?.annotations?.[
				ANNOTATIONS.configHash
			];
		expect(annotation("a=1")).toBeDefined();
		expect(annotation("a=1")).toBe(annotation("a=1"));
		expect(annotation("a=2")).not.toBe(annotation("a=1"));
		const none = buildDeployment(desired(), opts);
		expect(none.spec?.template.metadata?.annotations?.[ANNOTATIONS.configHash]).toBeUndefined();
		expect(none.spec?.template.spec?.securityContext?.fsGroup).toBeUndefined();
	});

	it("keeps secret contents out of annotations and labels", () => {
		const d = desired(mount([{ name: "k", content: "TOPSECRET", secret: true }]));
		const dep = buildDeployment(d, opts);
		expect(JSON.stringify([dep.metadata, dep.spec?.template.metadata])).not.toContain("TOPSECRET");
	});

	it("refuses oversized mounts and duplicate mount paths", () => {
		const big = desired(
			mount([
				{ name: "a", content: "x".repeat(200 * 1024), secret: false },
				{ name: "b", content: "x".repeat(100 * 1024), secret: false },
			]),
		);
		expect(message(() => buildConfigObjects(big))).toContain("BAD_REQUEST");
		const dup = desired({
			configMounts: [
				{ mountPath: "/etc/a", files: [{ name: "a", content: "1", secret: false }] },
				{ mountPath: "/etc/a", files: [{ name: "b", content: "2", secret: false }] },
			],
		});
		expect(message(() => buildConfigObjects(dup))).toContain("BAD_REQUEST");
	});
});

describe("agent-side refusal", () => {
	it("throws POLICY_VIOLATION for a published port without the policy", () => {
		const d = desired({ ports: [{ container: 8080, publish: { hostPort: 30080 } }] });
		expect(message(() => validateWorkload(d))).toContain("POLICY_VIOLATION");
	});

	it("throws POLICY_VIOLATION for an undelivered certificate and a redirect loop", () => {
		const cert = desired({
			domains: [{ host: "a.example.com", port: 8080, certificateId: "cert_9" }],
		});
		expect(message(() => validateWorkload(cert))).toContain("POLICY_VIOLATION");
		const loop = desired({
			domains: [{ host: "a.example.com", port: 8080 }],
			redirects: [{ fromHost: "a.example.com", toUrl: "https://a.example.com/" }],
		});
		expect(message(() => validateWorkload(loop))).toContain("POLICY_VIOLATION");
	});

	it("throws BAD_REQUEST from the renderer for a NodePort outside the range that policy allows", () => {
		const d = desired(
			{ ports: [{ container: 8080, publish: { hostPort: 40_000 } }] },
			{ publishPolicy: { ...allowPublish, allowPrivilegedPorts: true } },
		);
		const msg = message(() => validateWorkload(d));
		expect(msg).toContain("BAD_REQUEST");
		expect(msg).toContain("NodePort range");
	});

	it("accepts a workload using every feature", () => {
		const d = desired(
			{
				domains: [{ host: "a.example.com", port: 8080, certificateId: "cert_1" }],
				redirects: [
					{ fromHost: "a.example.com", fromPath: "/old", toUrl: "https://b.example.com/" },
				],
				configMounts: [
					{ mountPath: "/etc/app", files: [{ name: "a.conf", content: "x", secret: false }] },
				],
				ports: [{ container: 8080, publish: { hostPort: 30_080 } }],
			},
			{
				publishPolicy: allowPublish,
				basicAuth: { users: [{ username: "ann", hash: HASH }] },
				certificates: [{ id: "cert_1", certificatePem: CERT, privateKeyPem: KEY }],
			},
		);
		expect(() => validateWorkload(d)).not.toThrow();
	});
});

type Stored = { kind: Kind; name: string; labels: Record<string, string> };

/** Minimal in-memory stand-in for the parts of KubeApi that applyService and pruneSuperseded use. */
function fakeCtx() {
	const store = new Map<string, Stored>();
	const key = (kind: string, name: string) => `${kind}/${name}`;
	const api = {
		apply: async (
			kind: Kind,
			obj: { metadata?: { name?: string; labels?: Record<string, string> } },
		) => {
			const name = obj.metadata?.name ?? "";
			store.set(key(kind, name), { kind, name, labels: obj.metadata?.labels ?? {} });
			return obj;
		},
		delete: async (kind: Kind, name: string) => {
			store.delete(key(kind, name));
		},
		list: async (kind: Kind, o: { labelSelector?: string }) => {
			const wanted = (o.labelSelector ?? "")
				.split(",")
				.filter(Boolean)
				.map((p) => p.split("="));
			return [...store.values()]
				.filter((s) => s.kind === kind && wanted.every(([k, v]) => s.labels[k ?? ""] === v))
				.map((s) => ({ metadata: { name: s.name } }));
		},
	};
	const ctx = { api } as unknown as Ctx;
	const names = (kind: Kind) =>
		[...store.values()]
			.filter((s) => s.kind === kind)
			.map((s) => s.name)
			.sort();
	return { ctx, api, names };
}

describe("ensure and prune", () => {
	it("creates and removes the published Service and policy with the ports", async () => {
		const { ctx, names } = fakeCtx();
		const withPort = desired(
			{ ports: [{ container: 8080, publish: { hostPort: 30_080 } }] },
			{ publishPolicy: allowPublish },
		);
		await applyService(ctx, withPort, "api");
		expect(names("Service")).toEqual(["api", "api-published"]);
		expect(names("NetworkPolicy")).toEqual(["api-published"]);
		await applyService(ctx, desired(), "api");
		expect(names("Service")).toEqual(["api"]);
		expect(names("NetworkPolicy")).toEqual([]);
	});

	it("prunes superseded config objects and TLS secrets but keeps the current ones and foreign secrets", async () => {
		const { ctx, api, names } = fakeCtx();
		const mount = (c: string) => ({
			configMounts: [{ mountPath: "/etc/app", files: [{ name: "a", content: c, secret: false }] }],
		});
		const v1 = desired(mount("1"));
		const v2 = desired(mount("2"));
		for (const c of buildConfigObjects(v1)) await api.apply(c.kind, c.object as never);
		for (const c of buildConfigObjects(v2)) await api.apply(c.kind, c.object as never);
		await api.apply("Secret", {
			metadata: { name: "api-env", labels: { [LABELS.workloadId]: "svc_abc123" } },
		} as never);
		await api.apply("Secret", {
			metadata: {
				name: "api-tls-old",
				labels: { [LABELS.workloadId]: "svc_abc123", [OBJECT_KIND_LABEL]: "tls" },
			},
		} as never);
		expect(names("ConfigMap")).toHaveLength(2);
		await pruneSuperseded(ctx, v2);
		expect(names("ConfigMap")).toEqual([buildConfigObjects(v2)[0]?.object.metadata?.name]);
		expect(names("Secret")).toEqual(["api-env"]);
	});
});
