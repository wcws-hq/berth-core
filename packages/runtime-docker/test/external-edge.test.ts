import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDGE_NETWORK, EDGE_PROXY_CONTAINER, LABELS, scopeName } from "@wcws/runtime";
import type Docker from "dockerode";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	COMPONENTS,
	DOCKER_LABELS,
	EXTERNAL_EDGE_HTTP_PORT,
	EXTERNAL_EDGE_HTTPS_PORT,
	EXTERNAL_ROUTE_PREFIX,
	TRAEFIK_IMAGE,
} from "../src/constants";
import { IngressStore } from "../src/ingress-store";
import { DockerRuntime } from "../src/runtime";
import { desiredWorkload } from "./fixtures";

const PROXY = "wcws-control-traefik";
const CONTROL_NETWORK = "wcws-control_edge";
const ENV_REF = { orgSlug: "wcwstest", projectSlug: "shop", environmentSlug: "dev" };
const ENV_NETWORK = scopeName(ENV_REF);
const STALE_NETWORK = "wcws-stale-environment";

function notFound(what: string): Error {
	return Object.assign(new Error(`no such ${what}`), { statusCode: 404 });
}

type World = {
	/** Present means the proxy container exists. */
	proxy?: {
		running?: boolean;
		networks: Record<string, { Gateway?: string }>;
		labels?: Record<string, string>;
		httpPort?: number;
	};
	/** Containers the engine lists as running workloads. */
	workloads?: { Id: string; State: string; Labels: Record<string, string> }[];
};

/** A small, honest stand-in for the engine: it answers what the runtime asks and records what it is told to do. */
function fakeEngine(world: World) {
	const calls: string[] = [];
	const created: Docker.ContainerCreateOptions[] = [];
	const proxyInfo = () => {
		const proxy = world.proxy;
		if (!proxy) throw notFound("container");
		const ports = proxy.httpPort
			? {
					[`${EXTERNAL_EDGE_HTTP_PORT}/tcp`]: [
						{ HostIp: "0.0.0.0", HostPort: String(proxy.httpPort) },
					],
					[`${EXTERNAL_EDGE_HTTPS_PORT}/tcp`]: [{ HostIp: "0.0.0.0", HostPort: "443" }],
				}
			: {};
		return {
			Id: "proxy-id",
			State: { Running: proxy.running ?? true, ExitCode: 0 },
			Config: { Labels: proxy.labels ?? {} },
			HostConfig: { PortBindings: ports },
			NetworkSettings: { Networks: proxy.networks },
		};
	};
	const container = (id: string) => ({
		id,
		inspect: async () => {
			if (id === PROXY || id === "proxy-id") return proxyInfo();
			throw notFound("container");
		},
		start: async () => {
			calls.push(`start ${id}`);
		},
		wait: async () => ({ StatusCode: 0 }),
		kill: async (options?: { signal?: string }) => {
			calls.push(`kill ${id} ${options?.signal ?? ""}`);
		},
		logs: async () => Buffer.alloc(0),
		remove: async () => {
			calls.push(`remove ${id}`);
		},
	});
	const docker = {
		ping: async () => undefined,
		info: async () => ({ OperatingSystem: "Ubuntu 24.04" }),
		getContainer: container,
		createContainer: async (options: Docker.ContainerCreateOptions) => {
			created.push(options);
			return container(`job-${created.length}`);
		},
		getNetwork: (name: string) => ({
			inspect: async () => {
				calls.push(`inspect-network ${name}`);
				return { Name: name };
			},
			connect: async (options: { Container: string }) => {
				calls.push(`connect ${name} ${options.Container}`);
			},
			disconnect: async (options: { Container: string }) => {
				calls.push(`disconnect ${name} ${options.Container}`);
			},
		}),
		createNetwork: async (options: { Name: string }) => {
			calls.push(`create-network ${options.Name}`);
		},
		listNetworks: async (options?: { filters?: { label?: string[] } }) => {
			const all = [
				{ Name: ENV_NETWORK, Labels: { [LABELS.environment]: "dev" } },
				{ Name: STALE_NETWORK, Labels: { [LABELS.environment]: "gone" } },
				{ Name: CONTROL_NETWORK, Labels: {} },
				{ Name: EDGE_NETWORK, Labels: {} },
			];
			const wanted = options?.filters?.label ?? [];
			return all.filter((n) => wanted.every((key) => key in n.Labels));
		},
		listContainers: async (options?: { filters?: { label?: string[] } }) => {
			const labels = options?.filters?.label ?? [];
			return labels.includes(`${DOCKER_LABELS.component}=${COMPONENTS.job}`)
				? []
				: (world.workloads ?? []);
		},
		getVolume: () => ({ inspect: async () => ({}) }),
		createVolume: async () => {
			calls.push("create-volume");
		},
		getImage: () => ({ inspect: async () => ({}) }),
	};
	return { docker: docker as unknown as Docker, calls, created };
}

let server: Server;
let httpPort = 0;
beforeAll(async () => {
	server = createServer((_req, res) => res.end("ok"));
	const listening = Promise.withResolvers<void>();
	server.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const address = server.address();
	if (address && typeof address === "object") httpPort = address.port;
});
afterAll(() => {
	server.close();
});

const dataDirs: string[] = [];
afterEach(() => {
	for (const dir of dataDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function dataDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "wcws-external-edge-"));
	dataDirs.push(dir);
	return dir;
}

const LABELS_OF_COMPOSE_PROXY = {
	[DOCKER_LABELS.httpsPort]: "443",
	[DOCKER_LABELS.acme]: "true",
	[DOCKER_LABELS.dnsResolvers]: "",
	[DOCKER_LABELS.resolver]: "le",
};

function routedWorkload(network: string) {
	return {
		Id: "wl-1",
		State: "running",
		Labels: {
			[LABELS.org]: ENV_REF.orgSlug,
			[LABELS.project]: ENV_REF.projectSlug,
			[LABELS.environment]: ENV_REF.environmentSlug,
			[DOCKER_LABELS.routing]: JSON.stringify({
				domains: [{ host: "shop.example.com", port: 80, path: "/", https: true }],
			}),
			network,
		},
	};
}

const ingress = { httpPort: 80, httpsPort: 443, acmeEmail: "ops@example.com" };

function external(world: World, options: { drainMs?: number } = {}) {
	const engine = fakeEngine(world);
	const dir = dataDir();
	const runtime = new DockerRuntime({
		dataDir: dir,
		docker: engine.docker,
		externalEdge: { container: PROXY, reservedHosts: ["berth.example.com"] },
		drainMs: options.drainMs ?? 0,
	});
	return { runtime, dir, ...engine };
}

const healthyProxy = (): NonNullable<World["proxy"]> => ({
	networks: { [EDGE_NETWORK]: { Gateway: "172.30.0.1" }, [CONTROL_NETWORK]: {} },
	labels: LABELS_OF_COMPOSE_PROXY,
	httpPort,
});

describe("external edge: preparing the node", () => {
	it("creates no proxy, no network and no ACME volume, and never restarts or removes the proxy", async () => {
		const { runtime, calls, created } = external({ proxy: healthyProxy() });
		await runtime.prepare(ingress);

		expect(created.every((o) => o.Labels?.[DOCKER_LABELS.component] === COMPONENTS.job)).toBe(true);
		expect(created.some((o) => o.Image === TRAEFIK_IMAGE || o.name === EDGE_PROXY_CONTAINER)).toBe(
			false,
		);
		expect(calls.filter((c) => c.startsWith("create-network"))).toEqual([]);
		expect(calls).not.toContain("create-volume wcws-edge-acme");
		expect(
			calls.filter(
				(c) => /proxy-id|wcws-control-traefik/.test(c) && /^(start|remove|kill)/.test(c),
			),
		).toEqual([]);
	});

	it("attaches only the environment networks that need the proxy, to the named container, and leaves the control plane's network alone", async () => {
		const proxy = healthyProxy();
		proxy.networks = { ...proxy.networks, [STALE_NETWORK]: {} };
		const { runtime, calls } = external({ proxy, workloads: [routedWorkload(ENV_NETWORK)] });
		await runtime.prepare(ingress);

		expect(calls).toContain(`connect ${ENV_NETWORK} ${PROXY}`);
		expect(calls).toContain(`disconnect ${STALE_NETWORK} ${PROXY}`);
		expect(calls.some((c) => c.startsWith("disconnect") && c.includes(CONTROL_NETWORK))).toBe(
			false,
		);
		expect(calls.some((c) => c.startsWith("disconnect") && c.includes(EDGE_NETWORK))).toBe(false);
		expect(calls.some((c) => c.includes(EDGE_PROXY_CONTAINER))).toBe(false);
	});

	it("explains what is wrong when the proxy is missing, stopped or not on the edge network", async () => {
		await expect(external({}).runtime.prepare(ingress)).rejects.toThrow(/does not exist/);
		await expect(
			external({ proxy: { ...healthyProxy(), running: false } }).runtime.prepare(ingress),
		).rejects.toThrow(/is not running/);
		await expect(
			external({
				proxy: { ...healthyProxy(), networks: { [CONTROL_NETWORK]: {} } },
			}).runtime.prepare(ingress),
		).rejects.toThrow(new RegExp(`not on the ${EDGE_NETWORK} network`));
	});

	it("ignores DNS providers instead of failing the preparation", async () => {
		const { runtime } = external({ proxy: healthyProxy() });
		await expect(
			runtime.prepare({
				...ingress,
				dnsProviders: [
					{ kind: "cloudflare", id: "dns_1", env: { CF_DNS_API_TOKEN: "x" } },
				] as never,
			}),
		).resolves.toBeUndefined();
	});
});

describe("external edge: where the waker and the forwarding go", () => {
	const original = process.platform;
	afterEach(() => {
		Object.defineProperty(process, "platform", { value: original });
	});

	it("takes the waker address from the named container's address on the edge network", async () => {
		Object.defineProperty(process, "platform", { value: "linux" });
		const { runtime, calls } = external({ proxy: healthyProxy() });
		expect(await runtime.sleep.wakerAddress(18099)).toEqual({
			bindHost: "172.30.0.1",
			proxyUrl: "http://172.30.0.1:18099",
		});
		expect(calls.filter((c) => c.startsWith("inspect-network"))).toEqual([]);
	});

	it("forwards to the proxy's own published ports, not the ones this runtime would have used", async () => {
		const { runtime } = external({ proxy: healthyProxy() });
		expect(await runtime.sleep.edge()).toEqual({
			host: "127.0.0.1",
			httpPort: httpPort,
			httpsPort: 443,
		});
	});
});

describe("external edge: route files", () => {
	const ref = {
		workloadId: "svc_web",
		orgSlug: ENV_REF.orgSlug,
		projectSlug: ENV_REF.projectSlug,
		environmentSlug: ENV_REF.environmentSlug,
		name: "web",
	};
	const routing = { domains: [{ host: "shop.example.com", port: 80, path: "/", https: true }] };
	type Internals = {
		writeRouting(
			r: typeof ref,
			x: typeof routing,
			t: { kind: "single"; servers: string[] },
		): Promise<void>;
		routing: { clear(r: typeof ref): Promise<void> };
	};

	function withControlFile() {
		const setup = external({ proxy: healthyProxy() });
		const dynamic = join(setup.dir, "traefik", "dynamic");
		mkdirSync(dynamic, { recursive: true });
		const control = join(dynamic, "berth-control.yml");
		writeFileSync(control, "http: {}\n");
		return { ...setup, dynamic, control, internals: setup.runtime as unknown as Internals };
	}

	it("names every file with the reserved prefix, so it cannot be the control plane's file", async () => {
		const { internals, dynamic, control } = withControlFile();
		await internals.writeRouting(ref, routing, { kind: "single", servers: ["web-1"] });
		const files = readdirSync(dynamic).sort();
		expect(files).toHaveLength(2);
		const written = files.find((f) => f !== "berth-control.yml") ?? "";
		expect(written.startsWith(EXTERNAL_ROUTE_PREFIX)).toBe(true);
		expect(written.endsWith(".yml")).toBe(true);
		expect(readFileSync(control, "utf8")).toBe("http: {}\n");
	});

	it("names the proxy's own certificate resolver, read from its label", async () => {
		const { internals, dynamic } = withControlFile();
		await internals.writeRouting(ref, routing, { kind: "single", servers: ["web-1"] });
		const file = readdirSync(dynamic).find((f) => f.startsWith(EXTERNAL_ROUTE_PREFIX)) ?? "";
		const yaml = readFileSync(join(dynamic, file), "utf8");
		expect(yaml).toContain("certResolver: le");
		expect(yaml).not.toContain("letsencrypt");
	});

	it("removes only its own file when a route is cleared, and never the control plane's", async () => {
		const { internals, dynamic, control } = withControlFile();
		await internals.writeRouting(ref, routing, { kind: "single", servers: ["web-1"] });
		await internals.routing.clear(ref);
		expect(readdirSync(dynamic)).toEqual(["berth-control.yml"]);
		expect(readFileSync(control, "utf8")).toBe("http: {}\n");
		// Clearing a route that has no file is fine too.
		await internals.routing.clear(ref);
		expect(readdirSync(dynamic)).toEqual(["berth-control.yml"]);
	});

	it("refuses to write a route on the control plane's host, and writes nothing", async () => {
		const { internals, dynamic } = withControlFile();
		await expect(
			internals.writeRouting(
				ref,
				{ domains: [{ host: "Berth.Example.com", port: 80, path: "/", https: true }] },
				{ kind: "single", servers: ["web-1"] },
			),
		).rejects.toThrow(/control plane's own address/);
		expect(readdirSync(dynamic)).toEqual(["berth-control.yml"]);
	});
});

describe("external edge: the control plane's host cannot be claimed", () => {
	/** An engine that fails on any use proves the refusal comes before anything is created. */
	const untouchable = new Proxy(
		{},
		{
			get() {
				throw new Error("the engine was used");
			},
		},
	) as unknown as Docker;
	const runtime = new DockerRuntime({
		dataDir: "/nonexistent-wcws-test",
		docker: untouchable,
		externalEdge: { container: PROXY, reservedHosts: ["berth.example.com"] },
	});
	const hooks = { onProgress: () => undefined, signal: new AbortController().signal };

	const onHost = (host: string, extra: Record<string, unknown> = {}) =>
		desiredWorkload({
			spec: {
				exposure: "public",
				domains: [{ host, port: 80, path: "/", https: true }],
				...extra,
			},
		});

	it("refuses a service domain equal to it before touching the engine", async () => {
		await expect(runtime.apply(onHost("berth.example.com"), hooks)).rejects.toThrow(
			/control plane's own address/,
		);
	});

	it("refuses a redirect that starts at it", async () => {
		const desired = onHost("shop.example.com", {
			redirects: [{ fromHost: "berth.example.com", toUrl: "https://shop.example.com/" }],
		});
		await expect(runtime.apply(desired, hooks)).rejects.toThrow(/control plane's own address/);
	});
});

describe("external edge: settings that cannot be combined", () => {
	it("refuses a bind address together with an external proxy, which would start a second proxy", () => {
		expect(
			() =>
				new DockerRuntime({
					dataDir: "/nonexistent-wcws-test",
					docker: {} as Docker,
					bindAddress: "0.0.0.0",
					externalEdge: { container: PROXY, reservedHosts: [] },
				}),
		).toThrow(/cannot be combined/);
	});

	it("keeps the route file names of an install that has no external proxy", () => {
		// An existing install must not see its route files renamed by this release.
		const ref = {
			workloadId: "w",
			orgSlug: "o",
			projectSlug: "p",
			environmentSlug: "e",
			name: "web",
		};
		const plain = new IngressStore("/nonexistent-wcws-test").fileName(ref);
		expect(plain.startsWith(EXTERNAL_ROUTE_PREFIX)).toBe(false);
		expect(new IngressStore("/nonexistent-wcws-test", EXTERNAL_ROUTE_PREFIX).fileName(ref)).toBe(
			`${EXTERNAL_ROUTE_PREFIX}${plain}`,
		);
	});
});
