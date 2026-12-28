import { LABELS } from "@wcws/runtime";
import { DesiredWorkloadSchema } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { DOCKER_LABELS } from "../src/constants";
import { buildContainerOptions } from "../src/container-spec";
import { planScale, servingGroup, sleepTargetsOf } from "../src/scale";
import { buildTraefikDynamicConfig, renderTraefikYaml } from "../src/traefik";
import { loopbackOf, wakerAddressFor } from "../src/waker-address";

const ref = {
	workloadId: "svc_1",
	orgSlug: "o",
	projectSlug: "p",
	environmentSlug: "e",
	name: "web",
};

const desired = (scaling: Record<string, unknown> | undefined) =>
	DesiredWorkloadSchema.parse({
		...ref,
		revisionId: "rev_1",
		image: `nginx:1.27.2@sha256:${"a".repeat(64)}`,
		spec: {
			replicas: 2,
			ports: [{ container: 80 }],
			domains: [{ host: "app.example.com", port: 80, https: false }],
			health: { type: "tcp", port: 80 },
			...(scaling ? { scaling } : {}),
		},
	});

const view = (index: number, running: boolean) => ({ id: `c${index}`, index, running });

describe("planScale", () => {
	it("starts stopped replicas, creates missing ones and keeps running ones", () => {
		const plan = planScale([view(0, true), view(1, false)], 4);
		expect(plan.keep.map((r) => r.index)).toEqual([0]);
		expect(plan.start.map((r) => r.index)).toEqual([1]);
		expect(plan.create).toEqual([2, 3]);
		expect(plan.retire).toEqual([]);
	});
	it("retires the highest indices first when scaling down", () => {
		const plan = planScale([view(0, true), view(1, true), view(2, true)], 1);
		expect(plan.retire.map((r) => r.index)).toEqual([2, 1]);
		expect(plan.keep.map((r) => r.index)).toEqual([0]);
	});
	it("scaling to zero retires everything", () => {
		expect(planScale([view(0, true), view(1, true)], 0).retire).toHaveLength(2);
	});
});

describe("container labels", () => {
	it("a workload without scaling carries an empty scaling label, never one an image could supply", () => {
		expect(buildContainerOptions(desired(undefined), 0).Labels?.[DOCKER_LABELS.scaling]).toBe("");
	});
	it("a sleeping workload records its health check and wake settings", () => {
		const label = buildContainerOptions(
			desired({ sleep: { enabled: true, wakeTimeoutSec: 20 } }),
			0,
		).Labels?.[DOCKER_LABELS.scaling];
		expect(JSON.parse(label ?? "{}")).toMatchObject({
			health: { type: "tcp", port: 80 },
			sleep: { wakeReplicas: 2, wakeTimeoutSec: 20 },
		});
	});
});

const container = (over: Partial<Docker.ContainerInfo> & { labels?: Record<string, string> }) =>
	({
		Id: "c",
		Names: ["/x"],
		Created: 1,
		State: "exited",
		Labels: {
			[LABELS.workloadId]: ref.workloadId,
			[LABELS.org]: ref.orgSlug,
			[LABELS.project]: ref.projectSlug,
			[LABELS.environment]: ref.environmentSlug,
			[LABELS.name]: ref.name,
			[LABELS.revision]: "rev_1",
			...over.labels,
		},
		...over,
	}) as Docker.ContainerInfo;

describe("sleepTargetsOf", () => {
	it("lists the hosts of workloads deployed to sleep, and nothing else", () => {
		const sleeping = buildContainerOptions(desired({ sleep: { enabled: true } }), 0).Labels ?? {};
		const plain = buildContainerOptions(desired(undefined), 0).Labels ?? {};
		const targets = sleepTargetsOf([
			container({ labels: sleeping }),
			container({ labels: { ...plain, [LABELS.workloadId]: "svc_2" } }),
		]);
		expect(targets).toHaveLength(1);
		expect(targets[0]?.ref.workloadId).toBe("svc_1");
		expect(targets[0]?.hosts[0]).toMatchObject({ host: "app.example.com", https: false });
		expect(targets[0]?.wakeTimeoutSec).toBe(30);
	});
	it("servingGroup prefers the revision with running containers", () => {
		const group = servingGroup([
			container({ Id: "old", State: "running", labels: { [LABELS.revision]: "rev_0" } }),
			container({ Id: "new", State: "exited", Created: 9 }),
		]);
		expect(group.map((c) => c.Id)).toEqual(["old"]);
	});
});

describe("routing config for asleep and awake", () => {
	const domains = desired(undefined).spec.domains;
	const render = (targets: Parameters<typeof buildTraefikDynamicConfig>[0]["targets"]) =>
		parse(
			renderTraefikYaml(
				buildTraefikDynamicConfig({ ref, domains, targets, httpsPort: 443, acme: false }),
			),
		);

	it("awake: the router points at the replicas", () => {
		const cfg = render({ kind: "single", servers: ["wcws-web-0", "wcws-web-1"] });
		const svc = Object.values(cfg.http.services)[0] as {
			loadBalancer: { servers: { url: string }[] };
		};
		expect(svc.loadBalancer.servers.map((s) => s.url)).toEqual([
			"http://wcws-web-0:80",
			"http://wcws-web-1:80",
		]);
	});
	it("asleep: the same routers point at the waker, with middlewares intact", () => {
		const cfg = render({ kind: "waker", url: "http://host.docker.internal:18099" });
		const svc = Object.values(cfg.http.services)[0] as {
			loadBalancer: { servers: { url: string }[] };
		};
		expect(svc.loadBalancer.servers).toEqual([{ url: "http://host.docker.internal:18099" }]);
		expect(Object.keys(cfg.http.routers).length).toBeGreaterThan(0);
	});
	it("asleep with basic auth: the proxy still checks the credentials first and keeps the header for the replay", () => {
		const hash = `$2y$10$${"a".repeat(53)}`;
		const withAuth = (targets: Parameters<typeof buildTraefikDynamicConfig>[0]["targets"]) =>
			parse(
				renderTraefikYaml(
					buildTraefikDynamicConfig({
						ref,
						domains,
						targets,
						httpsPort: 443,
						acme: false,
						basicAuth: { users: [{ username: "alice", hash }] },
					}),
				),
			);
		const authOf = (cfg: ReturnType<typeof withAuth>) =>
			Object.values(cfg.http.middlewares).find((m) => "basicAuth" in (m as object)) as {
				basicAuth: { removeHeader: boolean };
			};
		const asleep = withAuth({ kind: "waker", url: "http://host.docker.internal:18099" });
		// Kept for the waker, which replays the request to the proxy once the service is awake.
		expect(authOf(asleep).basicAuth.removeHeader).toBe(false);
		// An unauthenticated request meets the credential check on every router before it can reach the waker.
		const routers = Object.values(asleep.http.routers) as {
			middlewares: string[];
			service: string;
		}[];
		const authName = Object.keys(asleep.http.middlewares).find((k) => k.endsWith("-auth")) ?? "";
		expect(authName).not.toBe("");
		for (const router of routers.filter((r) => r.service in asleep.http.services)) {
			expect(router.middlewares).toContain(authName);
		}
		// Awake, the app never sees the credentials.
		const awake = withAuth({ kind: "single", servers: ["wcws-web-0"] });
		expect(authOf(awake).basicAuth.removeHeader).toBe(true);
	});
	it("refuses a waker address that could inject configuration", () => {
		for (const url of ["http://a:1/path", "https://a:1", "http://a b:1", "http://a:1\nx: y"]) {
			expect(() => render({ kind: "waker", url })).toThrow(/waker address/);
		}
	});
});

describe("waker address", () => {
	it("Docker Desktop and non-Linux hosts reach the loopback through host.docker.internal", () => {
		expect(
			wakerAddressFor({
				port: 18099,
				platform: "darwin",
				engineOs: "Docker Desktop",
				gateways: [],
			}),
		).toEqual({
			bindHost: "127.0.0.1",
			proxyUrl: "http://host.docker.internal:18099",
		});
	});
	it("a Linux engine binds the gateway of the edge network, never a wildcard", () => {
		const a = wakerAddressFor({
			port: 18099,
			platform: "linux",
			engineOs: "Ubuntu",
			gateways: ["fd00::1", "172.20.0.1"],
		});
		expect(a).toEqual({ bindHost: "172.20.0.1", proxyUrl: "http://172.20.0.1:18099" });
		expect(() =>
			wakerAddressFor({ port: 1, platform: "linux", engineOs: "", gateways: [] }),
		).toThrow();
	});
	it("loopbackOf maps wildcard binds to a dialable address", () => {
		expect(loopbackOf("0.0.0.0")).toBe("127.0.0.1");
		expect(loopbackOf("::")).toBe("::1");
		expect(loopbackOf("10.0.0.2")).toBe("10.0.0.2");
	});
});
