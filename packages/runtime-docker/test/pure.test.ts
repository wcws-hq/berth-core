import {
	canaryBackendName,
	containerName,
	parseCanaryBackend,
	revisionTag,
	volumeName,
} from "@wcws/runtime";
import { describe, expect, it } from "vitest";
import { buildContainerOptions, buildHostConfig, workloadConfigHash } from "../src/container-spec";
import { ChannelDecoder, FrameDemuxer, LinePrefixer } from "../src/demux";
import { rollingBatchSize } from "../src/deploy";
import { probeArgv } from "../src/health";
import { aggregatePhase, mapContainerState } from "../src/phase";
import { redactSecrets } from "../src/redact";
import { cpuPercent, memoryMiB, networkBytes, sumSamples, toSample } from "../src/stats";
import { pickFreeSubnet } from "../src/subnet";
import {
	buildEdgeProxyOptions,
	buildTraefikDynamicConfig,
	renderTraefikYaml,
	type TraefikDynamicConfig,
} from "../src/traefik";
import { desiredWorkload } from "./fixtures";

describe("buildHostConfig", () => {
	const desired = desiredWorkload({
		spec: {
			volumes: [{ name: "data", mountPath: "/data", sizeGiB: 1 }],
			security: { readOnlyRootFilesystem: true, capabilitiesAdd: ["NET_BIND_SERVICE"] },
		},
	});
	const host = buildHostConfig(desired);

	it("drops every capability then adds only the requested ones", () => {
		expect(host.CapDrop).toEqual(["ALL"]);
		expect(host.CapAdd).toEqual(["NET_BIND_SERVICE"]);
	});

	it("never runs privileged and blocks privilege escalation", () => {
		expect(host.Privileged).toBe(false);
		expect(host.SecurityOpt).toEqual(["no-new-privileges:true"]);
	});

	it("applies resource limits and disables swap", () => {
		expect(host.Memory).toBe(64 * 1024 * 1024);
		expect(host.MemorySwap).toBe(host.Memory);
		expect(host.NanoCpus).toBe(250_000_000);
		expect(host.PidsLimit).toBeGreaterThan(0);
	});

	it("uses named volumes only and gives a read-only rootfs a tmpfs /tmp", () => {
		expect(host.Binds).toBeUndefined();
		expect(host.Mounts).toEqual([
			{
				Type: "volume",
				Source: volumeName(refOf(desired), "data"),
				Target: "/data",
				ReadOnly: false,
			},
		]);
		expect(host.ReadonlyRootfs).toBe(true);
		expect(host.Tmpfs?.["/tmp"]).toContain("noexec");
	});

	it("omits CapAdd when none requested and keeps the rootfs writable by default", () => {
		const plain = buildHostConfig(desiredWorkload());
		expect(plain.CapAdd).toBeUndefined();
		expect(plain.ReadonlyRootfs).toBe(false);
		expect(plain.RestartPolicy).toEqual({ Name: "unless-stopped" });
		expect(plain.LogConfig?.Type).toBe("json-file");
	});
});

function refOf(d: ReturnType<typeof desiredWorkload>) {
	return {
		workloadId: d.workloadId,
		orgSlug: d.orgSlug,
		projectSlug: d.projectSlug,
		environmentSlug: d.environmentSlug,
		name: d.name,
	};
}

describe("buildContainerOptions", () => {
	it("runs as the spec user and merges secrets over env", () => {
		const d = desiredWorkload({ env: { A: "1", B: "plain" }, secrets: { B: "secret" } });
		const o = buildContainerOptions(d, 2);
		expect(o.User).toBe("10001:10001");
		expect(o.Env).toContain("B=secret");
		expect(o.Env).not.toContain("B=plain");
		expect(o.name).toBe(containerName(refOf(d), d.revisionId, 2));
		expect(o.Labels?.["wcws.io/replica"]).toBe("2");
		expect(o.Labels?.["wcws.io/revision"]).toBe(d.revisionId);
	});

	it("maps command to entrypoint and args to cmd", () => {
		const o = buildContainerOptions(
			desiredWorkload({ spec: { command: ["/app"], args: ["--x"] } }),
			0,
		);
		expect(o.Entrypoint).toEqual(["/app"]);
		expect(o.Cmd).toEqual(["--x"]);
	});

	it("labels routing only for public workloads with domains", () => {
		const routed = desiredWorkload({ spec: { domains: [{ host: "a.localhost", port: 80 }] } });
		expect(buildContainerOptions(routed, 0).Labels?.["wcws.io/routing"]).toContain("a.localhost");
		const internal = desiredWorkload({
			spec: { domains: [{ host: "a.localhost", port: 80 }], exposure: "internal" },
		});
		expect(buildContainerOptions(internal, 0).Labels?.["wcws.io/routing"]).toBe("");
	});

	it("has a stable config hash that changes with image, env and secrets but not replica count", () => {
		const base = desiredWorkload();
		expect(workloadConfigHash(base)).toBe(workloadConfigHash(desiredWorkload()));
		expect(workloadConfigHash(base)).not.toBe(
			workloadConfigHash(desiredWorkload({ image: "traefik/whoami:v1.11" })),
		);
		expect(workloadConfigHash(base)).not.toBe(
			workloadConfigHash(desiredWorkload({ secrets: { K: "v" } })),
		);
		expect(workloadConfigHash(base)).toBe(
			workloadConfigHash(desiredWorkload({ spec: { replicas: 3 } })),
		);
	});

	it("turns a cmd health check into a native engine healthcheck", () => {
		const o = buildContainerOptions(
			desiredWorkload({ spec: { health: { type: "cmd", command: ["/whoami", "--check"] } } }),
			0,
		);
		expect(o.Healthcheck?.Test).toEqual(["CMD", "/whoami", "--check"]);
	});
});

function routerServiceOf(cfg: TraefikDynamicConfig): string {
	return Object.values(cfg.http.routers)[0]?.service ?? "";
}

describe("buildTraefikDynamicConfig", () => {
	const ref = refOf(desiredWorkload());
	const base = { ref, httpsPort: 443, acme: false };

	it("routes Host + PathPrefix to container names on the edge network", () => {
		const cfg = buildTraefikDynamicConfig({
			...base,
			domains: [{ host: "app.example.com", port: 8080, path: "/api", https: false }],
			targets: { kind: "single", servers: ["c-a", "c-b"] },
		});
		const router = Object.values(cfg.http.routers)[0];
		expect(router?.rule).toBe("Host(`app.example.com`) && PathPrefix(`/api`)");
		expect(router?.entryPoints).toEqual(["web"]);
		const service = Object.values(cfg.http.services)[0];
		expect(service).toEqual({
			loadBalancer: { servers: [{ url: "http://c-a:8080" }, { url: "http://c-b:8080" }] },
		});
		expect(Object.keys(cfg.http.routers)).toHaveLength(1);
	});

	it("redirects http to https for public hosts and adds a tls router with the resolver", () => {
		const cfg = buildTraefikDynamicConfig({
			...base,
			acme: true,
			httpsPort: 8443,
			domains: [{ host: "app.example.com", port: 80, path: "/", https: true }],
			targets: { kind: "single", servers: ["c"] },
		});
		const routers = Object.entries(cfg.http.routers);
		expect(routers).toHaveLength(2);
		const web = routers.find(([, r]) => r.entryPoints[0] === "web")?.[1];
		const tls = routers.find(([, r]) => r.entryPoints[0] === "websecure")?.[1];
		expect(web?.middlewares[0]).toMatch(/-https$/);
		expect(tls?.tls).toEqual({ certResolver: "letsencrypt" });
		const redirect = Object.values(cfg.http.middlewares).find(
			(m) => "redirectScheme" in (m as object),
		);
		expect(redirect).toEqual({
			redirectScheme: { scheme: "https", permanent: true, port: "8443" },
		});
	});

	it("does not redirect *.localhost hosts and does not request certificates for them", () => {
		const cfg = buildTraefikDynamicConfig({
			...base,
			acme: true,
			domains: [{ host: "whoami.localhost", port: 80, path: "/", https: true }],
			targets: { kind: "single", servers: ["c"] },
		});
		expect(Object.values(cfg.http.middlewares).some((m) => "redirectScheme" in (m as object))).toBe(
			false,
		);
		const tls = Object.values(cfg.http.routers).find((r) => r.entryPoints[0] === "websecure");
		expect(tls?.tls).toEqual({});
		const web = Object.values(cfg.http.routers).find((r) => r.entryPoints[0] === "web");
		expect(web?.middlewares[0]).toMatch(/-headers$/);
	});

	it("always attaches the secure headers middleware", () => {
		const cfg = buildTraefikDynamicConfig({
			...base,
			domains: [{ host: "a.localhost", port: 80, path: "/", https: true }],
			targets: { kind: "single", servers: ["c"] },
		});
		const headers = Object.entries(cfg.http.middlewares).find(([k]) => k.endsWith("-headers"))?.[1];
		expect(headers).toMatchObject({
			headers: {
				contentTypeNosniff: true,
				frameDeny: true,
				referrerPolicy: "strict-origin-when-cross-origin",
			},
		});
		expect((headers as { headers: { stsSeconds: number } }).headers.stsSeconds).toBeGreaterThan(0);
	});

	const canaryConfig = (canaryPercent: number) =>
		buildTraefikDynamicConfig({
			...base,
			domains: [{ host: "a.localhost", port: 80, path: "/", https: false }],
			targets: {
				kind: "canary",
				stable: ["old"],
				canary: ["new"],
				canaryPercent,
				stableRevisionId: "rev_old",
				canaryRevisionId: "rev_new",
			},
		});

	it("builds weighted services for canary", () => {
		const cfg = canaryConfig(20);
		const weighted = Object.values(cfg.http.services).find((s) => "weighted" in s);
		expect(weighted).toMatchObject({
			weighted: { services: [{ weight: 80 }, { weight: 20 }] },
		});
		const routerService = Object.values(cfg.http.routers)[0]?.service ?? "";
		expect(cfg.http.services[routerService]).toBe(weighted);
	});

	it("names the canary legs after their revision so access logs can tell them apart", () => {
		const cfg = canaryConfig(25);
		const parent = routerServiceOf(cfg);
		const stableLeg = canaryBackendName(parent, "stable", "rev_old");
		const canaryLeg = canaryBackendName(parent, "canary", "rev_new");
		expect(Object.keys(cfg.http.services).sort()).toEqual([parent, stableLeg, canaryLeg].sort());
		expect(cfg.http.services[canaryLeg]).toEqual({
			loadBalancer: { servers: [{ url: "http://new:80" }] },
		});
		expect(cfg.http.services[parent]).toEqual({
			weighted: {
				services: [
					{ name: stableLeg, weight: 75 },
					{ name: canaryLeg, weight: 25 },
				],
			},
		});
		// The proxy logs the leg that answered; the control plane reads role and revision from what follows `<scope>-<name>-`.
		const afterWorkload = canaryLeg.slice(parent.length - "80".length);
		expect(parseCanaryBackend(afterWorkload)).toEqual({
			role: "canary",
			tag: revisionTag("rev_new"),
		});
	});

	it("routes everything to the stable leg at 0% without defining a canary leg", () => {
		const cfg = canaryConfig(0);
		expect(cfg.http.services[routerServiceOf(cfg)]).toMatchObject({
			weighted: { services: [{ weight: 100 }] },
		});
		expect(Object.keys(cfg.http.services).some((n) => n.includes("-canary-"))).toBe(false);
	});

	it("refuses a canary share outside 0 to 99", () => {
		expect(() => canaryConfig(100)).toThrow(/between 0 and 99/);
		expect(() => canaryConfig(-1)).toThrow(/between 0 and 99/);
	});

	it("rejects paths that could break out of the rule", () => {
		expect(() =>
			buildTraefikDynamicConfig({
				...base,
				domains: [{ host: "a.localhost", port: 80, path: "/x`) || Host(`evil.com", https: false }],
				targets: { kind: "single", servers: ["c"] },
			}),
		).toThrow(/not allowed/);
	});

	it("renders YAML with a managed header", () => {
		const yaml = renderTraefikYaml(
			buildTraefikDynamicConfig({
				...base,
				domains: [{ host: "a.localhost", port: 80, path: "/", https: false }],
				targets: { kind: "single", servers: ["c"] },
			}),
		);
		expect(yaml.startsWith("# Managed by Berth")).toBe(true);
		expect(yaml).toContain("http://c:80");
	});
});

describe("buildEdgeProxyOptions", () => {
	const input = {
		bindAddress: "127.0.0.1",
		httpPort: 18088,
		httpsPort: 18443,
		dynamicDir: "/data/traefik/dynamic",
	};

	it("is hardened and has no docker socket", () => {
		const { options } = buildEdgeProxyOptions(input);
		const host = options.HostConfig;
		expect(host?.CapDrop).toEqual(["ALL"]);
		expect(host?.CapAdd).toEqual(["NET_BIND_SERVICE"]);
		expect(host?.SecurityOpt).toEqual(["no-new-privileges:true"]);
		expect(host?.ReadonlyRootfs).toBe(true);
		expect(host?.Privileged).toBe(false);
		expect(JSON.stringify(options)).not.toContain("docker.sock");
		expect(host?.Mounts).toEqual([
			{
				Type: "bind",
				Source: "/data/traefik/dynamic",
				Target: "/etc/traefik/dynamic",
				ReadOnly: true,
			},
			{
				Type: "volume",
				Source: "wcws-edge-certs",
				Target: "/etc/traefik/certs",
				ReadOnly: true,
			},
		]);
		expect(host?.PortBindings?.["80/tcp"]).toEqual([{ HostIp: "127.0.0.1", HostPort: "18088" }]);
		expect(options.Cmd).toContain("--api=false");
		expect(options.Cmd?.some((a) => a.startsWith("--providers.docker"))).toBe(false);
	});

	it("enables ACME http challenge with a named volume only when an email is set", () => {
		const without = buildEdgeProxyOptions(input);
		expect(without.options.Cmd?.some((a) => a.includes("acme"))).toBe(false);
		const withAcme = buildEdgeProxyOptions({ ...input, acmeEmail: "ops@example.com" });
		expect(withAcme.options.Cmd).toContain(
			"--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web",
		);
		const acmeMount = (o: typeof withAcme) =>
			o.options.HostConfig?.Mounts?.some((m) => m.Source === "wcws-edge-acme");
		expect(acmeMount(withAcme)).toBe(true);
		expect(acmeMount(without)).toBe(false);
		expect(withAcme.hash).not.toBe(without.hash);
	});

	it("hash changes when ports or bind address change", () => {
		const a = buildEdgeProxyOptions(input).hash;
		expect(buildEdgeProxyOptions({ ...input, httpPort: 18089 }).hash).not.toBe(a);
		expect(buildEdgeProxyOptions({ ...input, bindAddress: "0.0.0.0" }).hash).not.toBe(a);
		expect(buildEdgeProxyOptions(input).hash).toBe(a);
	});
});

describe("stats math", () => {
	const raw = {
		cpu_stats: {
			cpu_usage: { total_usage: 300_000_000 },
			system_cpu_usage: 10_000_000_000,
			online_cpus: 4,
		},
		precpu_stats: { cpu_usage: { total_usage: 100_000_000 }, system_cpu_usage: 9_000_000_000 },
		memory_stats: { usage: 100 * 1024 * 1024, stats: { inactive_file: 20 * 1024 * 1024 } },
		networks: { eth0: { rx_bytes: 100, tx_bytes: 50 }, eth1: { rx_bytes: 1, tx_bytes: 2 } },
	};

	it("computes cpu percent from deltas scaled by online cpus", () => {
		// (200M / 1000M) * 4 * 100
		expect(cpuPercent(raw)).toBe(80);
	});

	it("returns 0 when there is no previous sample", () => {
		expect(cpuPercent({ cpu_stats: raw.cpu_stats })).toBe(0);
		expect(cpuPercent({})).toBe(0);
	});

	it("excludes page cache from memory (cgroup v2 and v1)", () => {
		expect(memoryMiB(raw)).toBe(80);
		expect(
			memoryMiB({
				memory_stats: { usage: 50 * 1024 * 1024, stats: { total_inactive_file: 10 * 1024 * 1024 } },
			}),
		).toBe(40);
		expect(
			memoryMiB({ memory_stats: { usage: 50 * 1024 * 1024, stats: { cache: 50 * 1024 * 1024 } } }),
		).toBe(0);
		expect(memoryMiB({ memory_stats: { usage: 10, stats: { inactive_file: 100 } } })).toBe(0);
	});

	it("sums network interfaces and replicas", () => {
		expect(networkBytes(raw)).toEqual({ rx: 101, tx: 52 });
		const total = sumSamples("w", [toSample(raw), toSample(raw)]);
		expect(total).toMatchObject({
			workloadId: "w",
			cpuPercent: 160,
			memoryMiB: 160,
			netRxBytes: 202,
			netTxBytes: 104,
		});
	});
});

describe("container state to phase", () => {
	const view = (o: Partial<Parameters<typeof mapContainerState>[0]>) =>
		mapContainerState({
			status: "running",
			running: true,
			restarting: false,
			exitCode: 0,
			oomKilled: false,
			...o,
		});

	it("maps single containers", () => {
		expect(view({}).state).toBe("ready");
		expect(view({ health: "healthy" }).state).toBe("ready");
		expect(view({ health: "starting" }).state).toBe("starting");
		expect(view({ health: "unhealthy" }).state).toBe("unhealthy");
		expect(view({ status: "created", running: false }).state).toBe("pending");
		expect(view({ status: "exited", running: false, exitCode: 0 }).state).toBe("stopped");
		expect(view({ status: "exited", running: false, exitCode: 137 }).state).toBe("stopped");
		expect(view({ status: "exited", running: false, exitCode: 1 })).toEqual({
			state: "stopped",
			detail: "exited with code 1",
		});
		expect(view({ status: "dead", running: false }).state).toBe("failed");
		expect(view({ status: "exited", running: false, oomKilled: true, exitCode: 137 }).state).toBe(
			"failed",
		);
		expect(view({ status: "restarting", running: true, restarting: true, exitCode: 2 }).state).toBe(
			"failed",
		);
	});

	it("aggregates replicas", () => {
		const r = (state: Parameters<typeof aggregatePhase>[0][number]["state"], detail?: string) => ({
			state,
			detail,
		});
		expect(aggregatePhase([r("ready"), r("ready")], 2)).toMatchObject({
			phase: "running",
			readyReplicas: 2,
		});
		expect(aggregatePhase([r("ready"), r("failed", "exited with code 1")], 2)).toMatchObject({
			phase: "degraded",
			readyReplicas: 1,
		});
		expect(aggregatePhase([r("starting")], 1).phase).toBe("starting");
		expect(aggregatePhase([r("failed")], 1).phase).toBe("failed");
		expect(aggregatePhase([r("unhealthy")], 1).phase).toBe("failed");
		expect(aggregatePhase([r("stopped"), r("stopped")], 2).phase).toBe("stopped");
		expect(aggregatePhase([r("pending")], 1).phase).toBe("pending");
		expect(aggregatePhase([], 1).phase).toBe("stopped");
	});
});

describe("FrameDemuxer", () => {
	const frame = (type: number, text: string) => {
		const payload = Buffer.from(text);
		const header = Buffer.alloc(8);
		header.writeUInt8(type, 0);
		header.writeUInt32BE(payload.length, 4);
		return Buffer.concat([header, payload]);
	};

	it("splits stdout and stderr frames", () => {
		const d = new FrameDemuxer();
		const out = d.push(Buffer.concat([frame(1, "hello "), frame(2, "oops"), frame(1, "world")]));
		expect(out.map((f) => [f.channel, f.data.toString()])).toEqual([
			["stdout", "hello "],
			["stderr", "oops"],
			["stdout", "world"],
		]);
	});

	it("reassembles frames split across chunks, even inside the header", () => {
		const d = new FrameDemuxer();
		const all = Buffer.concat([frame(1, "abcdef"), frame(2, "xyz")]);
		const out = [];
		for (let i = 0; i < all.length; i += 3) out.push(...d.push(all.subarray(i, i + 3)));
		expect(out.map((f) => f.data.toString())).toEqual(["abcdef", "xyz"]);
	});

	it("decodes multi-byte characters split across frames", () => {
		const d = new FrameDemuxer();
		const decoder = new ChannelDecoder();
		const euro = Buffer.from("€");
		const frames = [
			...d.push(
				Buffer.concat([frame(1, ""), Buffer.from([1, 0, 0, 0, 0, 0, 0, 2]), euro.subarray(0, 2)]),
			),
			...d.push(Buffer.concat([Buffer.from([1, 0, 0, 0, 0, 0, 0, 1]), euro.subarray(2)])),
		];
		expect(frames.map((f) => decoder.decode(f)).join("")).toBe("€");
	});

	it("prefixes lines across chunks", () => {
		const p = new LinePrefixer("replica-1");
		expect(p.apply("stdout", "one\ntw")).toBe("[replica-1] one\n[replica-1] tw");
		expect(p.apply("stdout", "o\n")).toBe("o\n");
		expect(p.apply("stdout", "three\n")).toBe("[replica-1] three\n");
	});
});

describe("pickFreeSubnet", () => {
	it("returns the first /24 not overlapping used networks", () => {
		expect(pickFreeSubnet("10.201.0.0/16", 24, [])).toBe("10.201.0.0/24");
		expect(pickFreeSubnet("10.201.0.0/16", 24, ["10.201.0.0/24", "10.201.1.0/24"])).toBe(
			"10.201.2.0/24",
		);
	});

	it("treats larger used blocks as covering many candidates and ignores IPv6", () => {
		expect(pickFreeSubnet("10.201.0.0/16", 24, ["10.201.0.0/20", "fd00::/64"])).toBe(
			"10.201.16.0/24",
		);
	});

	it("returns undefined when the pool is full or invalid", () => {
		expect(pickFreeSubnet("10.201.0.0/16", 24, ["10.201.0.0/16"])).toBeUndefined();
		expect(pickFreeSubnet("nonsense", 24, [])).toBeUndefined();
		expect(pickFreeSubnet("10.201.0.0/24", 16, [])).toBeUndefined();
	});
});

describe("probeArgv", () => {
	const http = {
		type: "http",
		path: "/health",
		port: 8080,
		intervalSec: 5,
		timeoutSec: 3,
		retries: 3,
		startPeriodSec: 0,
	} as const;

	it("builds argv arrays without a shell", () => {
		expect(probeArgv(http, "svc-a")).toEqual([
			"wget",
			"-q",
			"-T",
			"3",
			"-O",
			"/dev/null",
			"http://svc-a:8080/health",
		]);
		expect(
			probeArgv(
				{ type: "tcp", port: 5432, intervalSec: 5, timeoutSec: 2, retries: 3, startPeriodSec: 0 },
				"db",
			),
		).toEqual(["nc", "-z", "-w", "2", "db", "5432"]);
		expect(
			probeArgv(
				{
					type: "cmd",
					command: ["true"],
					intervalSec: 5,
					timeoutSec: 2,
					retries: 3,
					startPeriodSec: 0,
				},
				"x",
			),
		).toBeUndefined();
	});

	it("refuses a path that would redirect the probe to another host", () => {
		expect(() => probeArgv({ ...http, path: "@evil.example/" }, "svc-a")).toThrow();
	});
});

describe("redactSecrets and rolling batches", () => {
	it("removes secret values, longest first", () => {
		expect(redactSecrets("pw=hunter22 and hunter2", ["hunter2", "hunter22"])).toBe(
			"pw=[redacted] and [redacted]",
		);
		expect(redactSecrets("ab is short", ["ab"])).toBe("ab is short");
	});

	it("rolls one replica at a time up to five, then in 20% batches", () => {
		expect([1, 3, 5, 6, 10, 50].map(rollingBatchSize)).toEqual([1, 1, 1, 2, 2, 10]);
	});
});
