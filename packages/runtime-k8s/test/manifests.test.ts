import type { V1Deployment } from "@kubernetes/client-node";
import { canaryServiceName, LABELS, scopeName } from "@wcws/runtime";
import { DesiredWorkloadSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	buildCanaryService,
	buildDeployment,
	buildEnvSecret,
	buildIngresses,
	buildLimitRange,
	buildNamespace,
	buildNetworkPolicies,
	buildProbes,
	buildPullSecret,
	buildPvcs,
	buildRedirectMiddleware,
	buildResourceQuota,
	buildService,
	buildServiceAccount,
	buildWeightedRouting,
	DEFAULT_SCOPE_QUOTA,
	planStrategy,
} from "../src/index";
import { CANARY_LABEL } from "../src/names";

function desired(spec: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
	return DesiredWorkloadSchema.parse({
		workloadId: "svc_abc123",
		revisionId: "rev_1",
		orgSlug: "acme",
		projectSlug: "shop",
		environmentSlug: "prod",
		name: "api",
		image: "registry.example/api:1.2.3",
		spec: {
			replicas: 2,
			ports: [{ container: 8080 }],
			env: { LOG_LEVEL: "info", TOKEN_FROM_ENV: "plain" },
			...spec,
		},
		secrets: { DB_URL: "postgres://x", TOKEN_FROM_ENV: "secret-wins" },
		...extra,
	});
}

const ns = scopeName({ orgSlug: "acme", projectSlug: "shop", environmentSlug: "prod" });
const opts = {
	name: "api",
	replicas: 2,
	strategy: "RollingUpdate" as const,
	hasEnvSecret: true,
	hasPullSecret: false,
	progressDeadlineSeconds: 300,
};

describe("namespace manifests", () => {
	it("labels the namespace with enforce=<level> and audit/warn=restricted", () => {
		const n = buildNamespace(desired(), ns, "baseline");
		expect(n.metadata?.labels).toMatchObject({
			"pod-security.kubernetes.io/enforce": "baseline",
			"pod-security.kubernetes.io/enforce-version": "latest",
			"pod-security.kubernetes.io/audit": "restricted",
			"pod-security.kubernetes.io/warn": "restricted",
			[LABELS.managed]: "true",
			[LABELS.org]: "acme",
			[LABELS.project]: "shop",
			[LABELS.environment]: "prod",
		});
		expect(
			buildNamespace(desired(), ns, "restricted").metadata?.labels?.[
				"pod-security.kubernetes.io/enforce"
			],
		).toBe("restricted");
	});

	it("builds default-deny for ingress and egress plus the four explicit allows", () => {
		const policies = buildNetworkPolicies(
			ns,
			{
				ingressNamespace: "wcws-ingress",
				ingressPodLabels: { "app.kubernetes.io/name": "traefik" },
			},
			{ a: "b" },
		);
		const byName = Object.fromEntries(policies.map((p) => [p.metadata?.name ?? "", p]));
		expect(Object.keys(byName).sort()).toEqual([
			"wcws-allow-dns",
			"wcws-allow-ingress-controller",
			"wcws-allow-internet-egress",
			"wcws-allow-same-namespace",
			"wcws-default-deny",
		]);

		const deny = byName["wcws-default-deny"]?.spec;
		expect(deny?.podSelector).toEqual({});
		expect(deny?.policyTypes).toEqual(["Ingress", "Egress"]);
		expect(deny?.ingress).toBeUndefined();
		expect(deny?.egress).toBeUndefined();

		const same = byName["wcws-allow-same-namespace"]?.spec;
		expect(same?.ingress?.[0]?._from).toEqual([{ podSelector: {} }]);
		expect(same?.egress?.[0]?.to).toEqual([{ podSelector: {} }]);

		const ctrl = byName["wcws-allow-ingress-controller"]?.spec?.ingress?.[0]?._from?.[0];
		expect(ctrl?.namespaceSelector?.matchLabels).toEqual({
			"kubernetes.io/metadata.name": "wcws-ingress",
		});
		expect(ctrl?.podSelector?.matchLabels).toEqual({ "app.kubernetes.io/name": "traefik" });

		const dns = byName["wcws-allow-dns"]?.spec?.egress?.[0];
		expect(dns?.ports).toEqual([
			{ protocol: "UDP", port: 53 },
			{ protocol: "TCP", port: 53 },
		]);
		expect(dns?.to?.[0]?.namespaceSelector?.matchLabels).toEqual({
			"kubernetes.io/metadata.name": "kube-system",
		});

		const internet = byName["wcws-allow-internet-egress"]?.spec?.egress?.[0]?.to ?? [];
		const v4 = internet.find((p) => p.ipBlock?.cidr === "0.0.0.0/0");
		expect(v4?.ipBlock?.except).toEqual(
			expect.arrayContaining(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"]),
		);
		expect(internet.some((p) => p.ipBlock?.cidr === "::/0")).toBe(true);
		for (const p of policies) expect(p.metadata?.namespace).toBe(ns);
	});

	it("builds a ResourceQuota and a LimitRange", () => {
		const q = buildResourceQuota(ns, { ...DEFAULT_SCOPE_QUOTA, pods: 7 }, {});
		expect(q.spec?.hard).toMatchObject({
			pods: "7",
			"requests.cpu": "16",
			"limits.memory": "64Gi",
			persistentvolumeclaims: "50",
		});
		const lr = buildLimitRange(ns, {});
		expect(lr.spec?.limits[0]).toMatchObject({
			type: "Container",
			_default: { cpu: "500m", memory: "512Mi" },
			defaultRequest: { cpu: "100m", memory: "128Mi" },
		});
	});
});

describe("workload manifests", () => {
	it("hardens the pod and container security context from spec.security", () => {
		const d = desired({
			security: {
				profile: "restricted",
				runAsUser: 2000,
				runAsGroup: 3000,
				readOnlyRootFilesystem: true,
				capabilitiesAdd: ["NET_BIND_SERVICE"],
			},
		});
		const dep = buildDeployment(d, opts);
		const pod = dep.spec?.template.spec;
		expect(pod?.securityContext).toEqual({
			runAsNonRoot: true,
			runAsUser: 2000,
			runAsGroup: 3000,
			seccompProfile: { type: "RuntimeDefault" },
		});
		expect(pod?.automountServiceAccountToken).toBe(false);
		expect(pod?.enableServiceLinks).toBe(false);
		expect(pod?.serviceAccountName).toBe("api");
		const c = pod?.containers[0];
		expect(c?.securityContext).toEqual({
			allowPrivilegeEscalation: false,
			privileged: false,
			readOnlyRootFilesystem: true,
			runAsNonRoot: true,
			runAsUser: 2000,
			runAsGroup: 3000,
			capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] },
			seccompProfile: { type: "RuntimeDefault" },
		});
		// A read-only root needs a scratch /tmp.
		expect(c?.volumeMounts).toContainEqual({ name: "wcws-internal-tmp", mountPath: "/tmp" });
		expect(pod?.volumes).toContainEqual({
			name: "wcws-internal-tmp",
			emptyDir: { sizeLimit: "128Mi" },
		});
	});

	it("sets fsGroup to runAsGroup only when volumes exist, and does not add caps by default", () => {
		const plain = buildDeployment(desired(), opts);
		expect(plain.spec?.template.spec?.securityContext?.fsGroup).toBeUndefined();
		expect(plain.spec?.template.spec?.containers[0]?.securityContext?.capabilities).toEqual({
			drop: ["ALL"],
		});

		const withVol = buildDeployment(
			desired({
				volumes: [{ name: "data", mountPath: "/var/lib/data", sizeGiB: 5 }],
				security: { runAsGroup: 4242 },
			}),
			opts,
		);
		expect(withVol.spec?.template.spec?.securityContext?.fsGroup).toBe(4242);
		expect(withVol.spec?.template.spec?.volumes).toContainEqual({
			name: "data",
			persistentVolumeClaim: { claimName: "api-data" },
		});
		expect(withVol.spec?.template.spec?.containers[0]?.volumeMounts).toContainEqual({
			name: "data",
			mountPath: "/var/lib/data",
		});
	});

	it("maps resources, env precedence, secrets and rolling update settings", () => {
		const dep = buildDeployment(desired({ resources: { cpuMillis: 800, memoryMiB: 256 } }), opts);
		const c = dep.spec?.template.spec?.containers[0];
		expect(c?.resources).toEqual({
			requests: { cpu: "200m", memory: "256Mi" },
			limits: { cpu: "800m", memory: "256Mi" },
		});
		// A key present in both env and secrets only appears as a secret, so envFrom cannot be shadowed.
		expect(c?.env).toEqual([{ name: "LOG_LEVEL", value: "info" }]);
		expect(c?.envFrom).toEqual([{ secretRef: { name: "api-env" } }]);
		expect(dep.spec?.strategy).toEqual({
			type: "RollingUpdate",
			rollingUpdate: { maxUnavailable: 0, maxSurge: 1 },
		});
		expect(dep.spec?.replicas).toBe(2);
		expect(dep.spec?.selector.matchLabels).toEqual({
			[LABELS.workloadId]: "svc_abc123",
			"wcws.io/deployment": "api",
		});
		expect(dep.spec?.template.metadata?.labels?.[LABELS.revision]).toBe("rev_1");
		expect(dep.spec?.minReadySeconds).toBe(5);

		const recreate = buildDeployment(desired(), {
			...opts,
			strategy: "Recreate",
			hasEnvSecret: false,
		});
		expect(recreate.spec?.strategy).toEqual({ type: "Recreate" });
		expect(recreate.spec?.template.spec?.containers[0]?.envFrom).toBeUndefined();
	});

	it("maps spec.health to startup, readiness and liveness probes", () => {
		const http = buildProbes({
			type: "http",
			path: "/healthz",
			port: 8080,
			intervalSec: 5,
			timeoutSec: 2,
			retries: 3,
			startPeriodSec: 20,
		});
		expect(http.readinessProbe).toMatchObject({
			httpGet: { path: "/healthz", port: 8080, scheme: "HTTP" },
			periodSeconds: 5,
			timeoutSeconds: 2,
			failureThreshold: 3,
		});
		expect(http.livenessProbe?.httpGet?.path).toBe("/healthz");
		expect(http.startupProbe?.failureThreshold).toBe(4 + 3);

		expect(
			buildProbes({
				type: "tcp",
				port: 5432,
				intervalSec: 10,
				timeoutSec: 3,
				retries: 3,
				startPeriodSec: 0,
			}).readinessProbe?.tcpSocket,
		).toEqual({ port: 5432 });
		expect(
			buildProbes({
				type: "cmd",
				command: ["pg_isready"],
				intervalSec: 10,
				timeoutSec: 3,
				retries: 3,
				startPeriodSec: 0,
			}).livenessProbe?.exec,
		).toEqual({ command: ["pg_isready"] });
		expect(buildProbes(undefined)).toEqual({});
		// No health check but a port: the port accepting connections is the readiness signal.
		expect(buildProbes(undefined, 8080)).toEqual({
			readinessProbe: {
				tcpSocket: { port: 8080 },
				periodSeconds: 2,
				timeoutSeconds: 2,
				failureThreshold: 3,
				successThreshold: 1,
			},
		});
	});

	it("drains before SIGTERM and gives the drain time inside the grace period", () => {
		const pod = buildDeployment(desired(), opts).spec?.template.spec;
		expect(pod?.containers[0]?.lifecycle).toEqual({ preStop: { sleep: { seconds: 5 } } });
		expect(pod?.terminationGracePeriodSeconds).toBe(35);
		expect(
			buildDeployment(desired({ ports: [] }), opts).spec?.template.spec?.containers[0]?.lifecycle,
		).toBeUndefined();
	});

	it("falls back to a TCP readiness probe and a 5 second minimum ready time when health is absent", () => {
		expect(buildDeployment(desired(), opts).spec?.minReadySeconds).toBe(5);
		expect(
			buildDeployment(desired(), opts).spec?.template.spec?.containers[0]?.readinessProbe
				?.tcpSocket,
		).toEqual({ port: 8080 });
		const withHealth = buildDeployment(desired({ health: { type: "tcp", port: 8080 } }), opts);
		expect(withHealth.spec?.minReadySeconds).toBe(0);
		expect(withHealth.spec?.template.spec?.containers[0]?.readinessProbe?.tcpSocket).toEqual({
			port: 8080,
		});
	});

	it("builds service account, secrets, pvcs and services", () => {
		const d = desired(
			{ volumes: [{ name: "data", mountPath: "/data", sizeGiB: 3 }] },
			{ pullAuth: { server: "reg.example", username: "u", password: "p" } },
		);
		const sa = buildServiceAccount(d, true);
		expect(sa.automountServiceAccountToken).toBe(false);
		expect(sa.imagePullSecrets).toEqual([{ name: "api-pull" }]);

		const secret = buildEnvSecret(d);
		expect(secret.type).toBe("Opaque");
		expect(Buffer.from(secret.data?.DB_URL ?? "", "base64").toString()).toBe("postgres://x");
		expect(secret.stringData).toBeUndefined();

		const pull = buildPullSecret(d);
		expect(pull?.type).toBe("kubernetes.io/dockerconfigjson");
		const cfg = JSON.parse(
			Buffer.from(pull?.data?.[".dockerconfigjson"] ?? "", "base64").toString(),
		);
		expect(cfg.auths["reg.example"].username).toBe("u");
		expect(buildPullSecret(desired())).toBeUndefined();

		const [pvc] = buildPvcs(d);
		expect(pvc?.metadata?.name).toBe("api-data");
		expect(pvc?.spec).toEqual({
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: "3Gi" } },
		});

		const svc = buildService(d, "api-green");
		expect(svc?.spec?.selector).toEqual({
			[LABELS.workloadId]: "svc_abc123",
			"wcws.io/deployment": "api-green",
		});
		expect(svc?.spec?.ports).toEqual([
			{ name: "tcp-8080", port: 8080, targetPort: 8080, protocol: "TCP" },
		]);
		expect(buildService(desired({ ports: [] }), "api")).toBeUndefined();
		const canary = buildCanaryService(d);
		expect(canary?.metadata?.name).toBe(canaryServiceName("api", "rev_1"));
		expect(canary?.metadata?.labels).toMatchObject({ [CANARY_LABEL]: "true" });
	});

	it("labels everything with the shared workload labels", () => {
		const dep = buildDeployment(desired(), opts);
		expect(dep.metadata?.labels).toMatchObject({
			[LABELS.managed]: "true",
			[LABELS.workloadId]: "svc_abc123",
			[LABELS.name]: "api",
		});
		expect(dep.metadata?.namespace).toBe(ns);
	});
});

describe("routing manifests", () => {
	const domains = [
		{ host: "api.example.com", port: 8080, https: true },
		{ host: "plain.example.com", port: 8080, path: "/v1", https: false },
	];

	it("emits a websecure+TLS ingress with an http redirect for https domains, and a plain web ingress otherwise", () => {
		const d = desired({ domains });
		const ingresses = buildIngresses(d, "api", { certResolver: "le" });
		expect(ingresses.map((i) => i.metadata?.name)).toEqual(["api-0-tls", "api-0", "api-1"]);

		const tls = ingresses[0];
		expect(tls?.spec?.ingressClassName).toBe("traefik");
		expect(tls?.spec?.tls).toEqual([{ hosts: ["api.example.com"] }]);
		expect(tls?.metadata?.annotations).toMatchObject({
			"traefik.ingress.kubernetes.io/router.entrypoints": "websecure",
			"traefik.ingress.kubernetes.io/router.tls": "true",
			"traefik.ingress.kubernetes.io/router.tls.certresolver": "le",
		});

		const redirect = ingresses[1];
		expect(redirect?.metadata?.annotations).toMatchObject({
			"traefik.ingress.kubernetes.io/router.entrypoints": "web",
			"traefik.ingress.kubernetes.io/router.middlewares": `${ns}-api-redirect-https@kubernetescrd`,
		});
		expect(redirect?.spec?.tls).toBeUndefined();

		const plain = ingresses[2];
		expect(plain?.spec?.rules?.[0]?.http?.paths[0]).toMatchObject({
			path: "/v1",
			pathType: "Prefix",
			backend: { service: { name: "api", port: { number: 8080 } } },
		});
		expect(
			plain?.metadata?.annotations?.["traefik.ingress.kubernetes.io/router.middlewares"],
		).toBeUndefined();
		expect(buildRedirectMiddleware(d)?.spec).toEqual({
			redirectScheme: { scheme: "https", permanent: true },
		});
		expect(buildRedirectMiddleware(desired({ domains: [domains[1] ?? {}] }))).toBeUndefined();
	});

	it("omits the cert resolver when none is configured and routes nothing for internal workloads", () => {
		const d = desired({ domains: [domains[0] ?? {}] });
		const [tls] = buildIngresses(d, "api");
		expect(
			tls?.metadata?.annotations?.["traefik.ingress.kubernetes.io/router.tls.certresolver"],
		).toBeUndefined();
		expect(
			buildIngresses(desired({ domains: [domains[0] ?? {}], exposure: "internal" }), "api"),
		).toEqual([]);
	});

	it("builds weighted TraefikService and IngressRoutes for a canary", () => {
		const d = desired({ domains });
		const { services, routes } = buildWeightedRouting(d, 20);
		expect(services).toHaveLength(1);
		expect(services[0]?.kind).toBe("TraefikService");
		expect(services[0]?.spec).toEqual({
			weighted: {
				services: [
					{ name: "api", kind: "Service", port: 8080, weight: 80 },
					{ name: canaryServiceName("api", "rev_1"), kind: "Service", port: 8080, weight: 20 },
				],
			},
		});
		expect(routes.map((r) => r.metadata.name)).toEqual(["api-0-tls", "api-0", "api-1"]);
		expect(routes[0]?.spec).toMatchObject({
			entryPoints: ["websecure"],
			tls: {},
			routes: [
				{
					match: "Host(`api.example.com`)",
					services: [{ name: "api-wrr-8080", kind: "TraefikService" }],
				},
			],
		});
		expect(routes[1]?.spec).toMatchObject({
			entryPoints: ["web"],
			routes: [{ middlewares: [{ name: "api-redirect-https" }] }],
		});
		expect(routes[2]?.spec).toMatchObject({
			routes: [{ match: "Host(`plain.example.com`) && PathPrefix(`/v1`)" }],
		});
	});
});

describe("strategy planning", () => {
	const running: V1Deployment[] = [
		{ metadata: { name: "api" }, spec: { replicas: 2, selector: {}, template: {} } },
	];

	it("keeps the requested strategy when nothing prevents it", () => {
		expect(planStrategy(desired({ strategy: { type: "bluegreen" } }), running)).toEqual({
			kind: "bluegreen",
		});
		expect(planStrategy(desired({ strategy: { type: "rolling" } }), [])).toEqual({
			kind: "rolling",
		});
	});

	it("replaces instead of overlapping when volumes are mounted", () => {
		const d = desired({
			strategy: { type: "rolling" },
			volumes: [{ name: "data", mountPath: "/data" }],
		});
		const plan = planStrategy(d, running);
		expect(plan.kind).toBe("recreate");
		expect(plan.note).toMatch(/same volume/);
	});

	it("falls back to rolling for a first canary or a canary without domains", () => {
		const withDomain = {
			strategy: { type: "canary" },
			domains: [{ host: "a.example.com", port: 8080 }],
		};
		expect(planStrategy(desired(withDomain), []).kind).toBe("rolling");
		expect(planStrategy(desired(withDomain), running).kind).toBe("canary");
		const noDomain = planStrategy(desired({ strategy: { type: "canary" } }), running);
		expect(noDomain.kind).toBe("rolling");
		expect(noDomain.note).toMatch(/no public domain/);
	});
});
