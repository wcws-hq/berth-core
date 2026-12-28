import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { request } from "node:http";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { getLogger } from "@wcws/logger";
import {
	type ApplyHooks,
	EDGE_NETWORK,
	EDGE_PROXY_CONTAINER,
	type EdgeEndpoint,
	type ExecSession,
	type ExecStream,
	type ImportJobSpec,
	type IngressOptions,
	type JobHooks,
	LABELS,
	type LocalImageInfo,
	type LogChunk,
	type ReleaseHooks,
	type Runtime,
	type SleepSupport,
	scopeName,
	type VolumeRestoreOptions,
	type VolumeTarget,
	volumeName,
	type WakerAddress,
	type WorkloadMetric,
} from "@wcws/runtime";
import {
	AppError,
	type CanaryStatus,
	DeliveredDnsProviderSchema,
	type DesiredWorkload,
	type DnsProviderKind,
	DnsProviderKindSchema,
	effectiveRunAs,
	evaluateDesiredWorkload,
	type ImportJobResult,
	isLocalImage,
	type NodeInfo,
	type NodeResources,
	normalizeImageReference,
	type PruneResult,
	type PruneTargets,
	type ReleaseResult,
	type RuntimeKind,
	type WorkloadContainer,
	type WorkloadRef,
	type WorkloadStatus,
} from "@wcws/shared";
import Docker from "dockerode";
import { followAccessLog } from "./access-log";
import {
	certDirName,
	certificateFileNames,
	installCertificates,
	validateCertificates,
} from "./certs";
import { populateConfigVolumes } from "./config-volumes";
import {
	DEFAULT_DRAIN_MS,
	DEFAULT_FALLBACK_SUBNET_POOL,
	DEFAULT_STABLE_MS,
	DOCKER_LABELS,
	EDGE_ACCESS_LOG_FILE,
	EDGE_ACME_VOLUME,
	EDGE_CERTS_VOLUME,
	EDGE_GID,
	EDGE_RESOLVER,
	EDGE_UID,
	EDGE_USER,
	EXTERNAL_EDGE_HTTP_PORT,
	EXTERNAL_EDGE_HTTPS_PORT,
	EXTERNAL_ROUTE_PREFIX,
	MIB,
	TRAEFIK_IMAGE,
} from "./constants";
import {
	hasPublishedPorts,
	isRouted,
	refOf,
	routingExtras,
	volumeLabels,
	type WorkloadRouting,
} from "./container-spec";
import {
	activateReplicas,
	nameOf,
	Rollout,
	type RoutingControl,
	replicaIndexOf,
	splitCanary,
} from "./deploy";
import { Engine, errorMessage, ignoreStatus, sleep, statusCodeOf } from "./engine";
import { killJobContainers, runImportJob } from "./import-job";
import { IngressStore } from "./ingress-store";
import { assertClaimsUnshared, parseRoutingLabel } from "./labels";
import { aggregatePhase, mapContainerState } from "./phase";
import { redactSecrets } from "./redact";
import { runReleaseContainer } from "./release";
import {
	assertPruneAllowed,
	containerLimits,
	diskMeter,
	dockerDataRoots,
	executePrune,
	planPrune,
	planToResult,
	takeSnapshot,
	toNodeResources,
} from "./resources";
import {
	type ScaleContext,
	scaleWorkload,
	sleepTargetsOf,
	wakeWorkload,
	workloadRoutingOf,
} from "./scale";
import { type RawStats, type StatsSample, sumSamples, toSample } from "./stats";
import { openExecSession, openExecStream, streamLogs } from "./streams";
import {
	buildEdgeProxyOptions,
	buildTraefikDynamicConfig,
	type RoutingTargets,
	renderTraefikYaml,
	sortedDnsKinds,
	validateResolverName,
} from "./traefik";
import { archiveVolume, restoreVolume } from "./volumes";
import { loopbackOf, wakerAddressFor } from "./waker-address";

const log = getLogger("runtime-docker");

/**
 * A proxy the control plane's compose project runs (single-server installs), used instead of creating one. The runtime
 * attaches it to environment networks and writes route files for it, but never creates, restarts or removes it.
 */
export type ExternalEdge = {
	/** Name of the proxy container. */
	container: string;
	/** Host names no route may claim, the control plane's own address first. */
	reservedHosts: readonly string[];
};

export type DockerRuntimeOptions = {
	/** Agent data directory; the proxy's dynamic config lives in `<dataDir>/traefik`. */
	dataDir: string;
	docker?: Docker;
	/** Host address the proxy binds. Defaults to loopback. Not allowed together with `externalEdge`. */
	bindAddress?: string;
	/** Use an existing proxy container instead of creating the edge proxy. Off unless the install asks for it. */
	externalEdge?: ExternalEdge;
	/** Milliseconds to keep the previous revision alive after traffic moved. */
	drainMs?: number;
	/** Address block used when Docker's built-in pools are exhausted. */
	fallbackSubnetPool?: string;
	/** How long a replica without a spec health check must stay up to count as healthy. */
	stableMs?: number;
	/** How often an external edge proxy is checked for having been recreated (milliseconds). */
	edgeWatchMs?: number;
};

type EdgeSettings = {
	httpsPort: number;
	acme: boolean;
	dnsKinds: DnsProviderKind[];
	/** Certificate resolver the route files name. */
	resolver: string;
};

function defaultDocker(): Docker {
	if (process.env.DOCKER_HOST) return new Docker();
	for (const socketPath of ["/var/run/docker.sock", `${homedir()}/.docker/run/docker.sock`]) {
		if (existsSync(socketPath)) return new Docker({ socketPath });
	}
	return new Docker();
}

/** Runs tasks with the same key one after another. */
class KeyedQueue {
	private readonly tails = new Map<string, Promise<unknown>>();

	run<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previous = this.tails.get(key) ?? Promise.resolve();
		const next = previous.then(task, task);
		const tail = next.catch(() => undefined);
		this.tails.set(key, tail);
		void tail.then(() => {
			if (this.tails.get(key) === tail) this.tails.delete(key);
		});
		return next;
	}
}

function normalizeArch(arch: string): string {
	if (arch === "x86_64") return "amd64";
	if (arch === "aarch64") return "arm64";
	return arch;
}

const EMAIL_RE = /^[^\s@=]+@[^\s@=]+\.[^\s@=]+$/;
/** How long a restart of a sleeping workload waits for it to come up. */
const WAKE_RESTART_MS = 5 * 60_000;
/** How often an external edge proxy is checked for having been recreated. */
const DEFAULT_EDGE_WATCH_MS = 20_000;

export class DockerRuntime implements Runtime {
	readonly kind: RuntimeKind = "docker";

	private readonly engine: Engine;
	private readonly store: IngressStore;
	private readonly accessLogDir: string;
	private readonly bindAddress: string;
	private readonly drainMs: number;
	private readonly stableMs: number;
	private readonly edgeWatchMs: number;
	private readonly queue = new KeyedQueue();
	private edge: EdgeSettings | undefined;
	/** The proxy container's name: the external one in single-server installs, else the one this runtime creates. */
	private readonly proxyName: string;
	private readonly external: ExternalEdge | undefined;
	private readonly reservedHosts: ReadonlySet<string>;
	/** The URL the proxy dials to reach the agent's waker; set once the waker listens. Sleeping routes point at it. */
	private wakerUrl: string | undefined;
	/** In-flight routed applies per environment network; the proxy must stay attached while > 0. */
	private readonly scopeHolds = new Map<string, number>();
	/** Database import jobs running here, by job id; aborting one kills its container. */
	private readonly importJobs = new Map<string, AbortController>();

	constructor(opts: DockerRuntimeOptions) {
		this.engine = new Engine(
			opts.docker ?? defaultDocker(),
			opts.fallbackSubnetPool ?? DEFAULT_FALLBACK_SUBNET_POOL,
		);
		if (opts.externalEdge && opts.bindAddress !== undefined) {
			throw new AppError(
				"BAD_REQUEST",
				"An external edge proxy and a bind address cannot be combined: the external proxy publishes its own ports, and this runtime would otherwise start a second proxy on 80 and 443.",
			);
		}
		this.external = opts.externalEdge;
		this.proxyName = opts.externalEdge?.container ?? EDGE_PROXY_CONTAINER;
		this.reservedHosts = new Set(
			(opts.externalEdge?.reservedHosts ?? []).map((h) => h.toLowerCase()),
		);
		this.store = new IngressStore(opts.dataDir, opts.externalEdge ? EXTERNAL_ROUTE_PREFIX : "");
		this.accessLogDir = join(opts.dataDir, "edge-access");
		this.bindAddress = opts.bindAddress ?? "127.0.0.1";
		this.drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
		this.stableMs = opts.stableMs ?? DEFAULT_STABLE_MS;
		this.edgeWatchMs = opts.edgeWatchMs ?? DEFAULT_EDGE_WATCH_MS;
	}

	private get docker(): Docker {
		return this.engine.docker;
	}

	/* ------------------------------------------------------------------ node */

	async ping(): Promise<void> {
		await this.docker.ping();
	}

	async info(): Promise<NodeInfo> {
		const info = (await this.docker.info()) as {
			Name?: string;
			OSType?: string;
			Architecture?: string;
			NCPU?: number;
			MemTotal?: number;
			ServerVersion?: string;
		};
		return {
			hostname: info.Name ?? "unknown",
			os: info.OSType ?? "linux",
			arch: normalizeArch(info.Architecture ?? "unknown"),
			cpus: info.NCPU ?? 0,
			memoryMiB: Math.floor((info.MemTotal ?? 0) / MIB),
			runtimeVersion: `docker ${info.ServerVersion ?? "unknown"}`,
		};
	}

	/* ------------------------------------------------------------------ ingress */

	async prepare(ingress: IngressOptions): Promise<void> {
		if (this.external) return this.prepareExternal(ingress);
		validateIngress(ingress, this.bindAddress);
		return this.queue.run("edge", async () => {
			const dynamicDir = await this.store.ensure();
			await this.engine.sweepJobs();
			await this.engine.ensureNetwork(EDGE_NETWORK, {
				[LABELS.managed]: "true",
				[DOCKER_LABELS.component]: "edge-network",
			});
			await this.engine.ensureImage(TRAEFIK_IMAGE);
			if (ingress.acmeEmail) await this.prepareAcmeVolume();
			await this.prepareCertsVolume(true);

			const accessLogDir = await this.prepareAccessLogDir();
			const { options, hash } = buildEdgeProxyOptions({
				accessLogDir,
				bindAddress: this.bindAddress,
				httpPort: ingress.httpPort,
				httpsPort: ingress.httpsPort,
				acmeEmail: ingress.acmeEmail,
				dnsProviders: ingress.dnsProviders,
				dynamicDir,
			});
			const existing = await ignoreStatus([404], () =>
				this.docker.getContainer(EDGE_PROXY_CONTAINER).inspect(),
			);
			if (existing && existing.Config.Labels?.[DOCKER_LABELS.configHash] !== hash) {
				log.info("edge proxy configuration changed, recreating it");
				await this.engine.removeContainer(existing.Id);
			}
			const current =
				existing && existing.Config.Labels?.[DOCKER_LABELS.configHash] === hash
					? existing
					: undefined;
			const container = current
				? this.docker.getContainer(current.Id)
				: await this.docker.createContainer(options);
			if (!current?.State.Running) {
				try {
					await container.start();
				} catch (err) {
					throw new AppError(
						"RUNTIME_ERROR",
						`The edge proxy could not start: ${errorMessage(err)}`,
					);
				}
			}
			await this.reconcileProxyNetworks();
			await this.waitForProxy(container.id);
			this.edge = {
				httpsPort: ingress.httpsPort,
				acme: Boolean(ingress.acmeEmail),
				dnsKinds: ingress.acmeEmail ? sortedDnsKinds(ingress.dnsProviders ?? []) : [],
				resolver: EDGE_RESOLVER,
			};
		});
	}

	/**
	 * Single-server installs: the proxy is the control plane's Traefik, which the compose project already runs. Nothing
	 * is created or restarted here. The runtime checks the proxy is up and on the edge network, hands the certificate
	 * volume and the access log directory to the proxy user, attaches the environment networks that need it and reads
	 * the proxy's settings from its labels. The options the control plane sends (ports, ACME email, DNS providers)
	 * describe a proxy this runtime would create, so they do not apply.
	 */
	private prepareExternal(ingress: IngressOptions): Promise<void> {
		return this.queue.run("edge", async () => {
			if ((ingress.dnsProviders ?? []).length > 0) {
				log.warn("DNS providers are not available with an external edge proxy, ignoring them");
			}
			await this.store.ensure();
			await this.engine.sweepJobs();
			const proxy = await this.inspectExternalProxy();
			await this.prepareCertsVolume(true);
			await this.prepareAccessLogDir();
			await this.reconcileProxyNetworks();
			await this.waitForProxy(proxy.Id, `${EXTERNAL_EDGE_HTTP_PORT}/tcp`);
			this.edge = undefined;
			await this.edgeSettings();
		});
	}

	private async inspectExternalProxy() {
		const proxy = await ignoreStatus([404], () =>
			this.docker.getContainer(this.proxyName).inspect(),
		);
		if (!proxy) {
			throw new AppError(
				"RUNTIME_ERROR",
				`The edge proxy container ${this.proxyName} does not exist. Start the control plane with its single-server compose file (berth apps enable).`,
			);
		}
		if (!proxy.State.Running) {
			throw new AppError(
				"RUNTIME_ERROR",
				`The edge proxy container ${this.proxyName} is not running.`,
			);
		}
		if (!proxy.NetworkSettings.Networks[EDGE_NETWORK]) {
			throw new AppError(
				"RUNTIME_ERROR",
				`The edge proxy container ${this.proxyName} is not on the ${EDGE_NETWORK} network, which the waker needs.`,
			);
		}
		return proxy;
	}

	/**
	 * An external proxy belongs to the control plane's compose project, which recreates it on upgrades. A recreated
	 * container comes back without the environment networks this runtime attached, and nothing would attach them again
	 * before the next deployment. So while the agent runs, the proxy's identity is checked, and a container that is new
	 * (or the first one seen after the agent started) gets its networks reconciled. Does nothing without an external proxy.
	 */
	async maintain(signal: AbortSignal): Promise<void> {
		if (!this.external) return;
		let seen: string | undefined;
		while (!signal.aborted) {
			try {
				const proxy = await ignoreStatus([404], () =>
					this.docker.getContainer(this.proxyName).inspect(),
				);
				if (proxy?.State.Running && proxy.Id !== seen) {
					await this.queue.run("edge", async () => {
						this.edge = undefined;
						await this.reconcileProxyNetworks();
					});
					seen = proxy.Id;
				}
			} catch (err) {
				log.warn(
					{ err: errorMessage(err) },
					"could not check the edge proxy's networks, trying again",
				);
			}
			await sleep(this.edgeWatchMs, signal).catch(() => undefined);
		}
	}

	private async prepareAcmeVolume(): Promise<void> {
		await this.engine.ensureVolume(EDGE_ACME_VOLUME, {
			[LABELS.managed]: "true",
			[DOCKER_LABELS.component]: "edge-acme",
		});
		// A fresh named volume is root-owned; the proxy runs unprivileged and must write acme.json.
		const result = await this.engine.runJob({
			cmd: ["chown", "-R", EDGE_USER, "/mnt"],
			user: "0:0",
			capAdd: ["CHOWN"],
			mounts: [{ Type: "volume", Source: EDGE_ACME_VOLUME, Target: "/mnt", ReadOnly: false }],
			timeoutMs: 60_000,
		});
		if (result.exitCode !== 0) {
			throw new AppError(
				"RUNTIME_ERROR",
				`Could not prepare the certificate volume: ${result.output}`,
			);
		}
	}

	/**
	 * The certificate volume is private to the proxy user: the root directory is owned by it and closed to
	 * everyone else. Without `always` this only runs when the volume is new.
	 */
	private async prepareCertsVolume(always: boolean): Promise<void> {
		const created = await this.engine.ensureVolume(EDGE_CERTS_VOLUME, {
			[LABELS.managed]: "true",
			[DOCKER_LABELS.component]: "edge-certs",
		});
		if (!created && !always) return;
		for (const cmd of [
			["chmod", "0700", "/mnt"],
			["chown", EDGE_USER, "/mnt"],
		]) {
			const result = await this.engine.runJob({
				cmd,
				user: "0:0",
				capAdd: ["CHOWN", "FOWNER"],
				mounts: [{ Type: "volume", Source: EDGE_CERTS_VOLUME, Target: "/mnt", ReadOnly: false }],
				timeoutMs: 60_000,
			});
			if (result.exitCode !== 0) {
				throw new AppError(
					"RUNTIME_ERROR",
					`Could not prepare the certificate volume: ${result.output}`,
				);
			}
		}
	}

	private async waitForProxy(containerId: string, httpKey = "80/tcp"): Promise<void> {
		const info = await this.docker.getContainer(containerId).inspect();
		const binding = info.HostConfig.PortBindings?.[httpKey]?.[0];
		const port = Number(binding?.HostPort);
		const host = this.proxyHost(binding?.HostIp);
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			const state = (await this.docker.getContainer(containerId).inspect()).State;
			if (!state.Running) {
				const tail = await this.engine.tailLogs(containerId, 15);
				throw new AppError(
					"RUNTIME_ERROR",
					`The edge proxy exited with code ${state.ExitCode}.${tail ? ` Output: ${tail}` : ""}`,
				);
			}
			if (await answersHttp(host, port)) return;
			await sleep(300);
		}
		throw new AppError(
			"RUNTIME_ERROR",
			`The edge proxy did not answer on ${host}:${port} within 30s.`,
		);
	}

	/** Where this machine reaches the proxy's published port: the runtime's own bind address, or the external proxy's. */
	private proxyHost(publishedOn: string | undefined): string {
		return this.external ? loopbackOf(publishedOn || "0.0.0.0") : loopbackOf(this.bindAddress);
	}

	/* ------------------------------------------------------------------ proxy attachment */

	/**
	 * The proxy joins the network of every environment that has a public workload, and nothing
	 * else shares a network with it. Workloads of different environments therefore cannot reach
	 * each other, while Traefik still resolves `http://<container>:<port>` on the shared network.
	 */
	private attachProxy(network: string): Promise<void> {
		return this.queue.run("edge", async () => {
			try {
				await this.docker.getNetwork(network).connect({ Container: this.proxyName });
			} catch (err) {
				if (/already exists/i.test(errorMessage(err))) return;
				throw err;
			}
		});
	}

	private async disconnectProxy(network: string): Promise<void> {
		try {
			await this.docker.getNetwork(network).disconnect({ Container: this.proxyName });
		} catch (err) {
			// The engine reports "not connected" as 500 on some versions and 403 on others.
			if (/not connected|no such (container|network)|not found/i.test(errorMessage(err))) return;
			throw err;
		}
	}

	/** Disconnects the proxy from an environment network once no public workload runs there. */
	private detachProxyIfUnused(ref: WorkloadRef): Promise<void> {
		const network = scopeName(ref);
		return this.queue.run("edge", async () => {
			if ((this.scopeHolds.get(network) ?? 0) > 0) return;
			const containers = await this.docker.listContainers({
				all: true,
				filters: {
					label: [
						`${LABELS.managed}=true`,
						`${LABELS.org}=${ref.orgSlug}`,
						`${LABELS.project}=${ref.projectSlug}`,
						`${LABELS.environment}=${ref.environmentSlug}`,
					],
				},
			});
			const stillPublic = containers.some(
				(c) =>
					parseRoutingLabel(c.Labels[DOCKER_LABELS.routing]) !== undefined &&
					["running", "restarting", "created"].includes(c.State),
			);
			if (!stillPublic) await this.disconnectProxy(network);
		});
	}

	/** After a proxy (re)creation: attach to the networks that need it, detach from the rest. */
	private async reconcileProxyNetworks(): Promise<void> {
		const needed = new Set<string>();
		for (const c of await this.engine.listAllWorkloadContainers()) {
			const { [LABELS.org]: org, [LABELS.project]: project, [LABELS.environment]: env } = c.Labels;
			if (c.State !== "running" || parseRoutingLabel(c.Labels[DOCKER_LABELS.routing]) === undefined)
				continue;
			if (org && project && env)
				needed.add(scopeName({ orgSlug: org, projectSlug: project, environmentSlug: env }));
		}
		const proxy = await this.docker.getContainer(this.proxyName).inspect();
		const joined = Object.keys(proxy.NetworkSettings.Networks).filter((n) => n !== EDGE_NETWORK);
		const attached = this.external ? await this.environmentNetworks(joined) : joined;
		for (const network of attached) {
			if (!needed.has(network)) await this.disconnectProxy(network);
		}
		for (const network of needed) {
			if (attached.includes(network)) continue;
			try {
				await this.docker.getNetwork(network).connect({ Container: this.proxyName });
			} catch (err) {
				if (statusCodeOf(err) === 404) continue; // network is gone, nothing to route to
				throw err;
			}
		}
	}

	/**
	 * An external proxy has networks of its own (the control plane's), and detaching it from those would take the web UI
	 * down. Only networks that belong to an environment are this runtime's to attach and detach.
	 */
	private async environmentNetworks(names: readonly string[]): Promise<string[]> {
		const owned = new Set(
			(await this.docker.listNetworks({ filters: { label: [LABELS.environment] } })).map(
				(n) => n.Name,
			),
		);
		return names.filter((n) => owned.has(n));
	}

	private async edgeSettings(): Promise<EdgeSettings> {
		if (this.edge) return this.edge;
		const proxy = await ignoreStatus([404], () =>
			this.docker.getContainer(this.proxyName).inspect(),
		);
		if (!proxy) {
			throw new AppError(
				"RUNTIME_ERROR",
				"The ingress proxy is not set up. Run prepare() before deploying workloads with domains.",
			);
		}
		const labels = proxy.Config.Labels ?? {};
		this.edge = {
			httpsPort: Number(labels[DOCKER_LABELS.httpsPort] ?? "443"),
			acme: labels[DOCKER_LABELS.acme] === "true",
			dnsKinds: (labels[DOCKER_LABELS.dnsResolvers] ?? "")
				.split(",")
				.filter((k): k is DnsProviderKind => DnsProviderKindSchema.safeParse(k).success),
			resolver: validateResolverName(labels[DOCKER_LABELS.resolver] ?? EDGE_RESOLVER),
		};
		return this.edge;
	}

	private readonly routing: RoutingControl = {
		route: async (desired, targets) => {
			await this.writeRouting(
				refOf(desired),
				{ domains: desired.spec.domains, ...routingExtras(desired) },
				targets,
			);
		},
		restore: async (ref, containers) => {
			const routing = workloadRoutingOf(containers);
			if (!routing) {
				await this.store.remove(ref);
				return;
			}
			// A routing read back from labels is checked again here, as the control plane checked it: the shape (strict
			// schema, in `workloadRoutingOf`) and that it does not claim a host another workload on this node serves.
			const byWorkload = new Map<string, Docker.ContainerInfo[]>();
			for (const c of await this.engine.listAllWorkloadContainers()) {
				const id = c.Labels[LABELS.workloadId];
				if (id && id !== ref.workloadId) byWorkload.set(id, [...(byWorkload.get(id) ?? []), c]);
			}
			assertClaimsUnshared(
				routing,
				[...byWorkload].flatMap(([workloadId, group]) => {
					const other = workloadRoutingOf(group);
					return other ? [{ workloadId, routing: other }] : [];
				}),
			);
			await this.writeRouting(ref, routing, {
				kind: "single",
				servers: containers.map(nameOf),
			});
		},
		clear: async (ref) => {
			// Give the proxy time to drop the route before containers go away, or clients see 502s.
			if (await this.store.remove(ref)) await sleep(this.drainMs);
		},
		restoreIdle: async (ref) => {
			const containers = await this.engine.listWorkloadContainers(ref);
			const url = this.wakerUrl;
			const routing = workloadRoutingOf(containers);
			if ((await this.store.readScale(ref)) === 0 && url !== undefined && routing) {
				await this.writeRouting(ref, routing, { kind: "waker", url });
				return;
			}
			await this.routing.clear(ref);
		},
	};

	/** The control plane's own address stays the control plane's: no route of an app may claim it. */
	private assertHostsAvailable(
		domains: readonly { host: string; wildcard?: boolean }[],
		redirects: readonly { fromHost: string }[] | undefined,
	): void {
		if (this.reservedHosts.size === 0) return;
		const hosts = [
			...domains.filter((d) => d.wildcard !== true).map((d) => d.host),
			...(redirects ?? []).map((r) => r.fromHost),
		];
		const claimed = hosts.find((h) => this.reservedHosts.has(h.toLowerCase()));
		if (claimed !== undefined) {
			throw new AppError(
				"POLICY_VIOLATION",
				`${claimed} is the control plane's own address on this server, so an app cannot use it.`,
			);
		}
	}

	private async writeRouting(
		ref: WorkloadRef,
		routing: WorkloadRouting,
		targets: RoutingTargets,
	): Promise<void> {
		this.assertHostsAvailable(routing.domains, routing.redirects);
		const edge = await this.edgeSettings();
		const config = buildTraefikDynamicConfig({
			...routing,
			ref,
			targets,
			httpsPort: edge.httpsPort,
			acme: edge.acme,
			dnsKinds: edge.dnsKinds,
			resolver: edge.resolver,
		});
		await this.store.write(ref, renderTraefikYaml(config));
	}

	/* ------------------------------------------------------------------ apply */

	async apply(desired: DesiredWorkload, hooks: ApplyHooks): Promise<WorkloadStatus> {
		const ref = refOf(desired);
		const violations = evaluateDesiredWorkload(desired);
		const errors = violations.filter((v) => v.severity === "error");
		if (errors.length > 0) {
			throw new AppError(
				"POLICY_VIOLATION",
				`Refusing to deploy: ${errors.map((v) => v.message).join(" ")}`,
				{
					violations: errors,
				},
			);
		}
		for (const v of violations) hooks.onProgress(`Warning: ${v.message}`);
		if (hasPublishedPorts(desired.spec) && desired.spec.replicas > 1) {
			throw new AppError(
				"BAD_REQUEST",
				"A workload with a published port runs one replica per node: the host port can only be bound once.",
			);
		}
		validateCertificates(desired.certificates);
		if (isRouted(desired.spec)) {
			const extras = routingExtras(desired);
			this.assertHostsAvailable(desired.spec.domains, extras.redirects);
			// Fails on unsafe route, redirect, auth and certificate values before anything is created.
			buildTraefikDynamicConfig({
				ref,
				domains: desired.spec.domains,
				targets: { kind: "single", servers: [] },
				httpsPort: 443,
				acme: false,
				...extras,
			});
		}

		return this.queue.run(ref.workloadId, async () => {
			const scope = scopeName(ref);
			const routed = isRouted(desired.spec);
			await this.ensureScope(ref);
			if (routed) {
				assertDnsResolvers(await this.edgeSettings(), desired);
				// Held for the whole rollout so a concurrent stop of a sibling cannot detach the proxy.
				this.scopeHolds.set(scope, (this.scopeHolds.get(scope) ?? 0) + 1);
			}
			try {
				if (routed) await this.attachProxy(scope);
				return await this.applyLocked(desired, hooks);
			} finally {
				if (routed) this.scopeHolds.set(scope, (this.scopeHolds.get(scope) ?? 1) - 1);
				await this.detachProxyIfUnused(ref);
			}
		});
	}

	private async applyLocked(desired: DesiredWorkload, hooks: ApplyHooks): Promise<WorkloadStatus> {
		const ref = refOf(desired);
		const secretValues = [
			...Object.values(desired.secrets),
			...desired.certificates.map((c) => c.privateKeyPem),
			...desired.spec.configMounts.flatMap((m) =>
				m.files.filter((f) => f.secret).map((f) => f.content),
			),
		];
		await this.ensureVolumes(desired);

		if (desired.spec.replicas === 0) {
			hooks.onProgress("Replicas is 0, stopping the workload.");
			await this.stopInternal(ref);
			await this.pruneConfigVolumes(ref);
			return this.statusOf(ref, desired.revisionId);
		}

		await this.ensureWorkloadImage(desired, hooks);
		const certificates = isRouted(desired.spec) ? desired.certificates : [];
		if (certificates.length > 0) {
			hooks.onProgress(`Installing ${certificates.length} certificate(s).`);
			await this.prepareCertsVolume(false);
			await installCertificates(this.engine, ref, certificates);
		}
		const rollout = new Rollout(
			{
				engine: this.engine,
				routing: this.routing,
				canaryMarker: {
					write: (r, revisionId) => this.store.writeCanary(r, revisionId),
					clear: (r) => this.store.removeCanary(r),
				},
				drainMs: this.drainMs,
				stableMs: this.stableMs,
			},
			desired,
			(m) => hooks.onProgress(redactSecrets(m, secretValues)),
			hooks.signal,
			secretValues,
		);
		try {
			const { heldCanary } = await rollout.run();
			await this.store.removeScale(ref);
			if (heldCanary) {
				// Certificate files and config volumes of both revisions stay until the canary is promoted or aborted.
				hooks.onProgress(
					"The canary is held: it runs next to the current revision and awaits the rollout decision.",
				);
				return this.statusOf(ref, desired.revisionId);
			}
		} finally {
			// Success: the previous revision is gone. Failure: the volumes of the revision that did not make it.
			await this.pruneConfigVolumes(ref);
		}
		// Only after the new routing is live and the old containers are gone: a rollback needs the old files.
		await this.pruneCertificates(ref, certificates);
		hooks.onProgress("Deployment finished.");
		return this.statusOf(ref, desired.revisionId);
	}

	/** The environment network the workload's containers (and its release container) join; created on first use. */
	private async ensureScope(ref: WorkloadRef): Promise<void> {
		await this.engine.ensureNetwork(scopeName(ref), {
			[LABELS.managed]: "true",
			[LABELS.org]: ref.orgSlug,
			[LABELS.project]: ref.projectSlug,
			[LABELS.environment]: ref.environmentSlug,
		});
	}

	private async ensureVolumes(desired: DesiredWorkload): Promise<void> {
		await populateConfigVolumes(this.engine, desired, refOf(desired));
		await this.ensureNamedVolumes(desired);
	}

	private async ensureNamedVolumes(desired: DesiredWorkload): Promise<void> {
		const ref = refOf(desired);
		for (const volume of desired.spec.volumes) {
			const name = volumeName(ref, volume.name);
			const created = await this.engine.ensureVolume(name, volumeLabels(desired, volume.name));
			if (!created) continue;
			// New named volumes are root-owned; hand them to the user the workload runs as.
			const { uid: runAsUser, gid: runAsGroup } = effectiveRunAs(desired.spec);
			const result = await this.engine.runJob({
				cmd: ["chown", "-R", `${runAsUser}:${runAsGroup}`, "/mnt"],
				user: "0:0",
				capAdd: ["CHOWN"],
				mounts: [{ Type: "volume", Source: name, Target: "/mnt", ReadOnly: false }],
				timeoutMs: 60_000,
			});
			if (result.exitCode !== 0) {
				throw new AppError(
					"RUNTIME_ERROR",
					`Could not prepare volume ${volume.name}: ${result.output}`,
				);
			}
		}
	}

	/** Removes config volumes no container of the workload references any more. Failures only warn. */
	private async pruneConfigVolumes(ref: WorkloadRef): Promise<void> {
		try {
			const used = new Set(
				(await this.engine.listWorkloadContainers(ref)).flatMap((c) =>
					(c.Mounts ?? []).flatMap((m) => (m.Name ? [m.Name] : [])),
				),
			);
			for (const name of await this.engine.listConfigVolumes(ref)) {
				if (!used.has(name)) await this.engine.removeVolume(name);
			}
		} catch (err) {
			log.warn(
				{ workloadId: ref.workloadId, reason: errorMessage(err) },
				"could not remove superseded config volumes",
			);
		}
	}

	/** Deletes every certificate file of the workload that the current revision does not use. */
	private pruneCertificates(
		ref: WorkloadRef,
		keep: DesiredWorkload["certificates"],
	): Promise<void> {
		return this.pruneCertificateFiles(
			ref,
			keep.flatMap((c) => {
				const n = certificateFileNames(c);
				return [n.cert, n.key];
			}),
		);
	}

	private async pruneCertificateFiles(ref: WorkloadRef, names: string[]): Promise<void> {
		if (!(await this.engine.volumeExists(EDGE_CERTS_VOLUME))) return;
		const dir = `/mnt/${certDirName(ref)}`;
		const cmd =
			names.length === 0
				? ["rm", "-rf", dir]
				: ["find", dir, "-type", "f", ...names.flatMap((n) => ["!", "-name", n]), "-delete"];
		const result = await this.engine.runJob({
			cmd,
			user: EDGE_USER,
			mounts: [{ Type: "volume", Source: EDGE_CERTS_VOLUME, Target: "/mnt", ReadOnly: false }],
			timeoutMs: 60_000,
		});
		if (result.exitCode !== 0) {
			log.warn({ workloadId: ref.workloadId }, "could not remove superseded certificate files");
		}
	}

	/* ------------------------------------------------------------------ stepped canary */

	/** The held canary and the stable containers, with the routing the canary revision was deployed with. */
	private async heldCanary(ref: WorkloadRef): Promise<{
		revisionId: string;
		canary: Docker.ContainerInfo[];
		stable: Docker.ContainerInfo[];
		routing: WorkloadRouting;
	}> {
		const revisionId = await this.store.readCanary(ref);
		if (revisionId === null) {
			throw new AppError(
				"CONFLICT",
				`Workload ${ref.name} has no canary held for a stepped rollout.`,
			);
		}
		const split = splitCanary(await this.engine.listWorkloadContainers(ref), revisionId);
		const canary = split.canary.filter((c) => c.State === "running");
		const stable = split.stable.filter((c) => c.State === "running");
		const routing = parseRoutingLabel(canary[0]?.Labels[DOCKER_LABELS.routing]);
		if (canary.length === 0 || routing === undefined) {
			throw new AppError("CONFLICT", `The canary of ${ref.name} is not running.`);
		}
		return { revisionId, canary, stable, routing };
	}

	async canarySetWeight(ref: WorkloadRef, percent: number): Promise<WorkloadStatus> {
		return this.queue.run(ref.workloadId, async () => {
			const held = await this.heldCanary(ref);
			if (held.stable.length === 0) {
				throw new AppError(
					"CONFLICT",
					`No replica of the stable revision of ${ref.name} is running, so traffic cannot be split.`,
				);
			}
			await this.writeRouting(ref, held.routing, {
				kind: "canary",
				stable: held.stable.map(nameOf),
				canary: held.canary.map(nameOf),
				canaryPercent: percent,
				stableRevisionId: held.stable[0]?.Labels[LABELS.revision] ?? "",
				canaryRevisionId: held.revisionId,
			});
			return this.statusOf(ref);
		});
	}

	async canaryPromote(ref: WorkloadRef, hooks: ApplyHooks): Promise<WorkloadStatus> {
		return this.queue.run(ref.workloadId, async () => {
			const held = await this.heldCanary(ref);
			await activateReplicas(
				this.engine,
				scopeName(ref),
				ref.name,
				held.canary.map((c) => c.Id),
			);
			await this.writeRouting(ref, held.routing, {
				kind: "single",
				servers: held.canary.map(nameOf),
			});
			hooks.onProgress("All traffic goes to the canary. Draining the previous revision.");
			await sleep(this.drainMs, hooks.signal);
			await Promise.all(
				held.stable.map(async (c) => {
					try {
						await this.engine.stopContainer(c.Id);
						await this.engine.removeContainer(c.Id);
					} catch (err) {
						log.warn(
							{ container: nameOf(c), reason: errorMessage(err) },
							"could not remove a container of the previous revision",
						);
						hooks.onProgress(`Could not remove ${nameOf(c)}: ${errorMessage(err)}`);
					}
				}),
			);
			await this.store.removeCanary(ref);
			await this.pruneConfigVolumes(ref);
			const files = Object.values(held.routing.certificates ?? {}).flatMap((f) => [
				basename(f.certFile),
				basename(f.keyFile),
			]);
			await this.pruneCertificateFiles(ref, files);
			hooks.onProgress("The canary is now the only revision.");
			return this.statusOf(ref, held.revisionId);
		});
	}

	async canaryAbort(ref: WorkloadRef): Promise<WorkloadStatus> {
		return this.queue.run(ref.workloadId, async () => {
			const revisionId = await this.store.readCanary(ref);
			if (revisionId === null) return this.statusOf(ref);
			const { canary, stable } = splitCanary(
				await this.engine.listWorkloadContainers(ref),
				revisionId,
			);
			const serving = stable.filter((c) => c.State === "running");
			if (serving.length === 0 && canary.some((c) => c.State === "running")) {
				throw new AppError(
					"CONFLICT",
					`No replica of the stable revision of ${ref.name} is running, so there is nothing to roll back to.`,
				);
			}
			if (serving.length > 0) await this.routing.restore(ref, serving);
			// Give the proxy time to drop the canary before its containers go away.
			await sleep(this.drainMs);
			await Promise.all(
				canary.map(async (c) => {
					await this.engine.stopContainer(c.Id);
					await this.engine.removeContainer(c.Id);
				}),
			);
			await this.store.removeCanary(ref);
			await this.pruneConfigVolumes(ref);
			return this.statusOf(ref);
		});
	}

	/** Makes the image available, and refuses one that carries labels the runtime reserves for its own state. */
	private async ensureWorkloadImage(desired: DesiredWorkload, hooks: ApplyHooks): Promise<void> {
		await this.pullWorkloadImage(desired, hooks);
		await this.engine.assertImageLabels(desired.image);
	}

	private async pullWorkloadImage(desired: DesiredWorkload, hooks: ApplyHooks): Promise<void> {
		if (isLocalImage(desired.image)) {
			// Built on this node and in no registry. Never pull it: whatever answered a pull for this name
			// (a registry on localhost, anything that squats the name) would not be our build.
			if (!(await this.engine.imageExists(desired.image))) {
				throw new AppError(
					"RUNTIME_ERROR",
					"The image built on this node is no longer here. Deploy again to rebuild it.",
				);
			}
			hooks.onProgress("Image ready.");
			return;
		}
		const pinned = desired.image.includes("@sha256:");
		if (pinned && !desired.pullAuth && (await this.engine.imageExists(desired.image))) return;
		hooks.onProgress(`Pulling ${desired.image.split("@")[0]}.`);
		try {
			await this.engine.pullImage(desired.image, {
				auth: desired.pullAuth,
				onProgress: hooks.onProgress,
				signal: hooks.signal,
			});
		} catch (err) {
			// Images built on this node are never in a registry; fall back to the local copy.
			if (hooks.signal.aborted || !(await this.engine.imageExists(desired.image))) throw err;
			hooks.onProgress("Registry pull failed, using the image that is already on this node.");
		}
		hooks.onProgress("Image ready.");
	}

	/* ------------------------------------------------------------------ lifecycle */

	async remove(ref: WorkloadRef, opts: { purgeVolumes: boolean }): Promise<void> {
		await this.queue.run(ref.workloadId, async () => {
			await this.routing.clear(ref);
			await this.store.removeCanary(ref);
			await this.store.removeScale(ref);
			const containers = await this.engine.listWorkloadContainers(ref);
			await Promise.all(
				containers.map(async (c) => {
					await this.engine.stopContainer(c.Id);
					await this.engine.removeContainer(c.Id);
				}),
			);
			await this.detachProxyIfUnused(ref);
			await this.engine.removeNetworkIfEmpty(scopeName(ref));
			// Both may hold secrets, so they go with the workload whatever purgeVolumes says.
			for (const name of await this.engine.listConfigVolumes(ref)) {
				await this.engine.removeVolume(name);
			}
			await this.removeCertificates(ref);
			if (opts.purgeVolumes) {
				const { Volumes } = await this.docker.listVolumes({
					filters: { label: [`${LABELS.workloadId}=${ref.workloadId}`, `${LABELS.managed}=true`] },
				});
				for (const v of Volumes ?? []) {
					await ignoreStatus([404], () => this.docker.getVolume(v.Name).remove());
				}
			}
		});
	}

	private async removeCertificates(ref: WorkloadRef): Promise<void> {
		if (!(await this.engine.volumeExists(EDGE_CERTS_VOLUME))) return;
		const result = await this.engine.runJob({
			cmd: ["rm", "-rf", `/mnt/${certDirName(ref)}`],
			user: EDGE_USER,
			mounts: [{ Type: "volume", Source: EDGE_CERTS_VOLUME, Target: "/mnt", ReadOnly: false }],
			timeoutMs: 60_000,
		});
		if (result.exitCode !== 0) {
			throw new AppError("RUNTIME_ERROR", `Could not remove the certificates: ${result.output}`);
		}
	}

	async stop(ref: WorkloadRef): Promise<void> {
		await this.queue.run(ref.workloadId, () => this.stopInternal(ref));
	}

	private async stopInternal(ref: WorkloadRef): Promise<void> {
		await this.routing.clear(ref);
		await this.store.removeScale(ref);
		await this.store.removeCanary(ref);
		const containers = await this.engine.listWorkloadContainers(ref);
		await Promise.all(containers.map((c) => this.engine.stopContainer(c.Id)));
		await this.detachProxyIfUnused(ref);
	}

	async restart(ref: WorkloadRef): Promise<void> {
		await this.queue.run(ref.workloadId, async () => {
			if ((await this.store.readScale(ref)) === 0) {
				// Restarting a sleeping workload wakes it: its containers are stopped on purpose.
				const hooks = { onProgress: () => undefined, signal: AbortSignal.timeout(WAKE_RESTART_MS) };
				if (await wakeWorkload(this.scaleContext, ref, hooks)) return;
			}
			const containers = await this.primaryContainers(ref);
			if (containers.length === 0) {
				throw new AppError("NOT_FOUND", `Workload ${ref.name} has no containers to restart.`);
			}
			if (
				containers.some((c) => parseRoutingLabel(c.Labels[DOCKER_LABELS.routing]) !== undefined)
			) {
				await this.edgeSettings();
				await this.attachProxy(scopeName(ref));
			}
			await Promise.all(containers.map((c) => this.docker.getContainer(c.Id).restart({ t: 10 })));
			// Routing is removed by stop(), so a restart of a stopped workload has to bring it back.
			await this.routing.restore(
				ref,
				containers.map((c) => ({ ...c, State: "running" })),
			);
		});
	}

	/* ------------------------------------------------------------------ status */

	async status(refs: WorkloadRef[]): Promise<WorkloadStatus[]> {
		return Promise.all(refs.map((ref) => this.statusOf(ref)));
	}

	private async statusOf(ref: WorkloadRef, preferRevision?: string): Promise<WorkloadStatus> {
		const { canary, serving } = await this.groupsOf(ref);
		const primary = pickPrimary(serving, canary ? undefined : preferRevision);
		const now = new Date().toISOString();
		if (!primary) {
			const agg = aggregatePhase([], 0);
			return {
				workloadId: ref.workloadId,
				phase: agg.phase,
				readyReplicas: 0,
				desiredReplicas: 0,
				message: agg.message,
				updatedAt: now,
				...(canary ? { canary: canaryStatusOf(canary) } : {}),
			};
		}
		const scaled = await this.store.readScale(ref);
		const view = groupView(primary, scaled);
		const asleep = scaled === 0;
		return {
			workloadId: ref.workloadId,
			revisionId: primary.revision,
			phase: view.phase,
			readyReplicas: view.readyReplicas,
			desiredReplicas: view.desiredReplicas,
			...(asleep ? { message: "Asleep: no replicas run until the next request.", asleep } : {}),
			...(!asleep && view.message ? { message: view.message } : {}),
			...(view.restarts > 0 ? { restarts: view.restarts } : {}),
			updatedAt: now,
			...(canary ? { canary: canaryStatusOf(canary) } : {}),
		};
	}

	/** Every revision group of a workload, split into the held canary (when there is one) and what serves. */
	private async groupsOf(
		ref: WorkloadRef,
	): Promise<{ canary: RevisionGroup | undefined; serving: RevisionGroup[] }> {
		const groups = await this.inspectGroups(ref);
		const canaryRevision = await this.store.readCanary(ref);
		const canary =
			canaryRevision === null ? undefined : groups.find((g) => g.revision === canaryRevision);
		return { canary, serving: canary ? groups.filter((g) => g !== canary) : groups };
	}

	private async inspectGroups(ref: WorkloadRef): Promise<RevisionGroup[]> {
		const containers = await this.engine.listWorkloadContainers(ref);
		const items = await Promise.all(
			containers.map(async (c) => {
				const info = await ignoreStatus([404], () => this.docker.getContainer(c.Id).inspect());
				if (!info) return undefined;
				const state = mapContainerState({
					status: info.State.Status,
					running: info.State.Running,
					restarting: info.State.Restarting,
					exitCode: info.State.ExitCode,
					oomKilled: info.State.OOMKilled,
					health: info.State.Health?.Status,
				});
				return { listing: c, info, state, revision: c.Labels[LABELS.revision] ?? "" };
			}),
		);
		const groups = new Map<string, RevisionGroup>();
		for (const item of items) {
			if (!item) continue;
			const group = groups.get(item.revision) ?? { revision: item.revision, created: 0, items: [] };
			group.items.push(item);
			group.created = Math.max(group.created, item.listing.Created);
			groups.set(item.revision, group);
		}
		return [...groups.values()];
	}

	/** Containers of the revision `status` reports on. */
	private async primaryContainers(ref: WorkloadRef) {
		// A held canary receives no traffic yet; logs, exec and restarts belong to the revision that serves.
		const primary = pickPrimary((await this.groupsOf(ref)).serving);
		return (primary?.items ?? [])
			.map((i) => i.listing)
			.sort((a, b) => replicaIndexOf(a) - replicaIndexOf(b));
	}

	/* ------------------------------------------------------------------ logs and exec */

	logs(
		ref: WorkloadRef,
		opts: {
			tail: number;
			follow: boolean;
			signal: AbortSignal;
			containerId?: string;
			since?: number;
			timestamps?: boolean;
		},
	): AsyncIterable<LogChunk> {
		const self = this;
		const { containerId, ...stream } = opts;
		return (async function* () {
			if (containerId !== undefined) {
				// Any container of the workload, a previous revision included, but never one that belongs to anything else.
				const own = (await self.engine.listWorkloadContainers(ref)).find(
					(c) => c.Id === containerId,
				);
				if (!own) throw new AppError("NOT_FOUND", "That container no longer exists.");
				yield* streamLogs(self.docker, [{ id: own.Id }], stream);
				return;
			}
			const containers = await self.primaryContainers(ref);
			if (containers.length === 0)
				throw new AppError("NOT_FOUND", `Workload ${ref.name} has no containers.`);
			const targets = containers.map((c) => ({
				id: c.Id,
				...(containers.length > 1 ? { label: `replica-${replicaIndexOf(c)}` } : {}),
			}));
			yield* streamLogs(self.docker, targets, stream);
		})();
	}

	async inspectImage(image: string, ref?: WorkloadRef): Promise<LocalImageInfo> {
		// The image the serving container was started from: a pull by another service can move the tag on this node
		// while this container still runs the old image.
		const running = ref
			? (await this.primaryContainers(ref)).find((c) => c.State === "running")
			: undefined;
		const found = await this.engine.imageInfo(running?.ImageID ?? normalizeImageReference(image));
		if (!found) throw new AppError("NOT_FOUND", `This node does not have the image ${image}.`);
		return found;
	}

	async containers(ref: WorkloadRef): Promise<WorkloadContainer[]> {
		const { canary, serving } = await this.groupsOf(ref);
		const primary = pickPrimary(serving);
		const describe = (group: RevisionGroup, kind: WorkloadContainer["group"]) =>
			[...group.items]
				.sort((a, b) => replicaIndexOf(a.listing) - replicaIndexOf(b.listing))
				.map(
					({ listing }): WorkloadContainer => ({
						id: listing.Id,
						name: (listing.Names[0] ?? listing.Id).replace(/^\//, ""),
						state: listing.State,
						status: listing.Status,
						createdAt: new Date(listing.Created * 1000).toISOString(),
						replica: replicaIndexOf(listing),
						group: kind,
					}),
				);
		const previous = serving.filter((g) => g !== primary).sort((a, b) => b.created - a.created);
		return [
			...(primary ? describe(primary, "current") : []),
			...(canary ? describe(canary, "canary") : []),
			...previous.flatMap((g) => describe(g, "previous")),
		].slice(0, 100);
	}

	private async runningContainer(ref: WorkloadRef): Promise<string> {
		const containers = await this.primaryContainers(ref);
		const running = containers.find((c) => c.State === "running");
		if (!running) throw new AppError("CONFLICT", `Workload ${ref.name} has no running container.`);
		return running.Id;
	}

	async exec(
		ref: WorkloadRef,
		command: string[],
		opts: { cols: number; rows: number },
	): Promise<ExecSession> {
		return openExecSession(this.docker, await this.runningContainer(ref), command, opts);
	}

	async execStream(
		ref: WorkloadRef,
		command: string[],
		opts?: { stdin?: Readable | Buffer; env?: Record<string, string> },
	): Promise<ExecStream> {
		return openExecStream(this.docker, await this.runningContainer(ref), command, opts);
	}

	async release(
		desired: DesiredWorkload,
		opts: { command: readonly string[]; timeoutSec: number } & ReleaseHooks,
	): Promise<ReleaseResult> {
		const errors = evaluateDesiredWorkload(desired).filter((v) => v.severity === "error");
		if (errors.length > 0) {
			throw new AppError(
				"POLICY_VIOLATION",
				`Refusing to run the release command: ${errors.map((v) => v.message).join(" ")}`,
				{ violations: errors },
			);
		}
		const secretValues = Object.values(desired.secrets);
		await this.ensureScope(refOf(desired));
		await this.ensureNamedVolumes(desired);
		await this.ensureWorkloadImage(desired, {
			onProgress: (message) => opts.onLog(redactSecrets(message, secretValues)),
			signal: opts.signal,
		});
		return runReleaseContainer(this.engine, desired, opts);
	}

	async importJob(spec: ImportJobSpec, hooks: JobHooks): Promise<ImportJobResult> {
		if (this.importJobs.has(spec.jobId)) {
			throw new AppError("CONFLICT", `Import job ${spec.jobId} is already running on this node.`);
		}
		const cancel = new AbortController();
		this.importJobs.set(spec.jobId, cancel);
		try {
			await this.ensureScope(spec.ref);
			return await runImportJob(this.engine, spec, hooks, cancel.signal);
		} finally {
			this.importJobs.delete(spec.jobId);
		}
	}

	async cancelJob(jobId: string): Promise<boolean> {
		const running = this.importJobs.get(jobId);
		if (running) {
			running.abort();
			return true;
		}
		return killJobContainers(this.engine, jobId);
	}

	/* ------------------------------------------------------------------ resources, prune, volumes */

	async resources(): Promise<NodeResources> {
		const snapshot = await takeSnapshot(this.docker);
		// Limits cost one inspect per container, so the containers Berth runs come first.
		const ids = [...snapshot.containers]
			.sort(
				(a, b) =>
					Number(b.labels[LABELS.managed] === "true") - Number(a.labels[LABELS.managed] === "true"),
			)
			.map((c) => c.id);
		return toNodeResources(snapshot, await containerLimits(this.docker, ids));
	}

	async prune(opts: {
		targets: PruneTargets;
		dryRun: boolean;
		confirm: boolean;
		signal: AbortSignal;
	}): Promise<PruneResult> {
		assertPruneAllowed(opts.targets, opts.dryRun, opts.confirm);
		const plan = planPrune(
			await takeSnapshot(this.docker),
			opts.targets,
			Math.floor(Date.now() / 1000),
		);
		if (opts.dryRun) return planToResult(plan, true);
		return executePrune(
			this.docker,
			plan,
			opts.signal,
			diskMeter(await dockerDataRoots(this.docker)),
		);
	}

	volumeArchive(
		ref: WorkloadRef,
		volume: VolumeTarget,
		opts: { signal: AbortSignal },
	): Promise<Readable> {
		return archiveVolume({ engine: this.engine }, ref, volume, opts);
	}

	volumeRestore(
		ref: WorkloadRef,
		volume: VolumeTarget,
		tar: Readable,
		opts: VolumeRestoreOptions,
	): Promise<void> {
		// Serialised with deploys and stops of the same workload, so the volume cannot be started mid-restore.
		return this.queue.run(ref.workloadId, () =>
			restoreVolume({ engine: this.engine }, ref, volume, tar, opts),
		);
	}

	/* ------------------------------------------------------------------ access log */

	accessLog(opts: { signal: AbortSignal }): AsyncIterable<string> {
		return followAccessLog({
			dir: this.accessLogDir,
			signal: opts.signal,
			reopen: async () => {
				// SIGUSR1 makes Traefik close and reopen its log files, which is how a rotation is picked up.
				await ignoreStatus([404, 409], () =>
					this.docker.getContainer(this.proxyName).kill({ signal: "SIGUSR1" }),
				);
			},
		});
	}

	/**
	 * The directory the proxy writes its access log into. The proxy runs as an unprivileged user, so a helper
	 * hands the directory to it (owner) and to the agent's group (read, rename and delete); nobody else gets
	 * access. A last step creates the log file as the proxy user, which proves the proxy can write there before
	 * it is told to. When any step fails the proxy runs without an access log rather than failing to start.
	 */
	private async prepareAccessLogDir(): Promise<string | undefined> {
		try {
			await mkdir(this.accessLogDir, { recursive: true, mode: 0o770 });
			const dir = await realpath(this.accessLogDir);
			const group = process.getgid?.() ?? EDGE_GID;
			const mounts: Docker.MountSettings[] = [
				{ Type: "bind", Source: dir, Target: "/mnt", ReadOnly: false },
			];
			// FSETID: without it the kernel silently drops the setgid bit that makes new files belong to the agent's group.
			const root = { user: "0:0", capAdd: ["CHOWN", "FOWNER", "FSETID"] };
			const steps = [
				{ ...root, cmd: ["chown", `${EDGE_UID}:${group}`, "/mnt"] },
				{ ...root, cmd: ["chmod", "2770", "/mnt"] },
				{ user: EDGE_USER, cmd: ["touch", `/mnt/${EDGE_ACCESS_LOG_FILE}`] },
			];
			for (const step of steps) {
				const result = await this.engine.runJob({ ...step, mounts, timeoutMs: 60_000 });
				if (result.exitCode !== 0) throw new Error(result.output);
			}
			return dir;
		} catch (err) {
			log.warn(
				{ err: errorMessage(err) },
				"could not prepare the access log directory, the edge proxy runs without an access log",
			);
			return undefined;
		}
	}

	/* ------------------------------------------------------------------ metrics */

	async metrics(): Promise<WorkloadMetric[]> {
		const containers = (await this.engine.listAllWorkloadContainers()).filter(
			(c) => c.State === "running",
		);
		const samples = await Promise.all(
			containers.map(async (c): Promise<[string, StatsSample] | undefined> => {
				const stats = await ignoreStatus([404, 409], () =>
					this.docker.getContainer(c.Id).stats({ stream: false }),
				);
				const workloadId = c.Labels[LABELS.workloadId];
				return stats && workloadId
					? [workloadId, toSample(stats as unknown as RawStats)]
					: undefined;
			}),
		);
		const byWorkload = new Map<string, StatsSample[]>();
		for (const entry of samples) {
			if (!entry) continue;
			byWorkload.set(entry[0], [...(byWorkload.get(entry[0]) ?? []), entry[1]]);
		}
		return [...byWorkload].map(([id, list]) => sumSamples(id, list));
	}

	/* ------------------------------------------------------------------ scaling and sleep */

	scale(ref: WorkloadRef, replicas: number, hooks: ApplyHooks): Promise<WorkloadStatus> {
		return this.queue.run(ref.workloadId, async () => {
			await scaleWorkload(this.scaleContext, ref, replicas, hooks);
			return this.statusOf(ref);
		});
	}

	private get scaleContext(): ScaleContext {
		return {
			engine: this.engine,
			store: this.store,
			drainMs: this.drainMs,
			stableMs: this.stableMs,
			wakerUrl: () => this.wakerUrl,
			writeRouting: (ref, routing, targets) => this.writeRouting(ref, routing, targets),
			attachProxy: (network) => this.attachProxy(network),
		};
	}

	readonly sleep: SleepSupport = {
		wakerAddress: (port) => this.wakerAddress(port),
		attach: (url) => {
			this.wakerUrl = url;
		},
		sleepers: async () => sleepTargetsOf(await this.engine.listAllWorkloadContainers()),
		wake: (ref, hooks) =>
			this.queue.run(ref.workloadId, async () => {
				await wakeWorkload(this.scaleContext, ref, hooks);
				return this.statusOf(ref);
			}),
		edge: () => this.edgeEndpoint(),
	};

	/**
	 * Where the waker listens and how the proxy container dials it. Docker Desktop (and any engine in a VM) reaches the
	 * host through `host.docker.internal`, which lands on the host's loopback. On a Linux engine the proxy reaches the host at
	 * the gateway of its own bridge network, so the waker binds that address and nothing else: it is never a public port.
	 */
	private async wakerAddress(port: number): Promise<WakerAddress> {
		const info = (await this.docker.info()) as { OperatingSystem?: string };
		return wakerAddressFor({
			port,
			platform: process.platform,
			engineOs: info.OperatingSystem ?? "",
			gateways: await this.edgeGateways(),
		});
	}

	/** Gateways of the edge network. An external proxy is asked for its own address on that network. */
	private async edgeGateways(): Promise<string[]> {
		if (this.external) {
			const proxy = await this.docker.getContainer(this.proxyName).inspect();
			const gateway = proxy.NetworkSettings.Networks[EDGE_NETWORK]?.Gateway;
			return gateway ? [gateway] : [];
		}
		const network = await this.docker.getNetwork(EDGE_NETWORK).inspect();
		return (network.IPAM?.Config ?? []).flatMap((c: { Gateway?: string }) =>
			c.Gateway ? [c.Gateway] : [],
		);
	}

	private async edgeEndpoint(): Promise<EdgeEndpoint> {
		const proxy = await this.docker.getContainer(this.proxyName).inspect();
		const ports = proxy.HostConfig.PortBindings ?? {};
		const httpBinding = ports[this.external ? `${EXTERNAL_EDGE_HTTP_PORT}/tcp` : "80/tcp"]?.[0];
		const httpsBinding = ports[this.external ? `${EXTERNAL_EDGE_HTTPS_PORT}/tcp` : "443/tcp"]?.[0];
		const httpPort = Number(httpBinding?.HostPort);
		const httpsPort = Number(httpsBinding?.HostPort);
		if (!Number.isInteger(httpPort) || !Number.isInteger(httpsPort)) {
			throw new AppError("RUNTIME_ERROR", "The edge proxy has no published ports to forward to.");
		}
		return { host: this.proxyHost(httpBinding?.HostIp), httpPort, httpsPort };
	}
}

/* ---------------------------------------------------------------------- helpers */

type InspectedItem = {
	listing: Awaited<ReturnType<Engine["listWorkloadContainers"]>>[number];
	info: Awaited<ReturnType<ReturnType<Docker["getContainer"]>["inspect"]>>;
	state: ReturnType<typeof mapContainerState>;
	revision: string;
};
type RevisionGroup = { revision: string; created: number; items: InspectedItem[] };

/** Phase, replica counts and restarts of one revision's containers. */
function groupView(group: RevisionGroup, scaled: number | null = null) {
	const desiredLabel = Number(group.items[0]?.info.Config.Labels?.[DOCKER_LABELS.desiredReplicas]);
	// `workload.scale` changes the count after the label was written; the marker is what is true then.
	const desiredReplicas =
		scaled ?? (Number.isFinite(desiredLabel) ? desiredLabel : group.items.length);
	const agg = aggregatePhase(
		group.items.map((i) => i.state),
		desiredReplicas,
	);
	return {
		phase: agg.phase,
		readyReplicas: agg.readyReplicas,
		desiredReplicas,
		message: agg.message,
		restarts: group.items.reduce((n, i) => n + (i.info.RestartCount ?? 0), 0),
	};
}

function canaryStatusOf(group: RevisionGroup): CanaryStatus {
	const view = groupView(group);
	return {
		revisionId: group.revision,
		phase: view.phase,
		readyReplicas: view.readyReplicas,
		desiredReplicas: view.desiredReplicas,
		...(view.message ? { message: view.message } : {}),
	};
}

/**
 * The revision a status report describes: the preferred one if it has containers, otherwise the
 * one with the most ready replicas, newest first on ties.
 */
function pickPrimary(groups: RevisionGroup[], prefer?: string): RevisionGroup | undefined {
	const preferred = groups.find((g) => g.revision === prefer);
	if (preferred) return preferred;
	const ready = (g: RevisionGroup) => g.items.filter((i) => i.state.state === "ready").length;
	return [...groups].sort((a, b) => ready(b) - ready(a) || b.created - a.created)[0];
}

function validateIngress(ingress: IngressOptions, bindAddress: string): void {
	const validPort = (p: number) => Number.isInteger(p) && p >= 1 && p <= 65535;
	if (
		!validPort(ingress.httpPort) ||
		!validPort(ingress.httpsPort) ||
		ingress.httpPort === ingress.httpsPort
	) {
		throw new AppError("BAD_REQUEST", "httpPort and httpsPort must be different valid TCP ports.");
	}
	if (isIP(bindAddress) === 0)
		throw new AppError("BAD_REQUEST", `bindAddress ${bindAddress} is not an IP address.`);
	if (ingress.acmeEmail !== undefined && !EMAIL_RE.test(ingress.acmeEmail)) {
		throw new AppError("BAD_REQUEST", "acmeEmail is not a valid email address.");
	}
	assertDnsProviders(ingress);
}

/**
 * The proxy only takes DNS providers that need an ACME account to be useful, one per kind, in the exact shape the
 * protocol defines. Error text names variables, never values.
 */
function assertDnsProviders(ingress: IngressOptions): void {
	const providers = ingress.dnsProviders ?? [];
	if (providers.length === 0) return;
	if (!ingress.acmeEmail) {
		throw new AppError(
			"BAD_REQUEST",
			"DNS providers need an ACME email. Set it in the organization policy and prepare the node again.",
		);
	}
	const kinds = new Set<string>();
	for (const provider of providers) {
		const parsed = DeliveredDnsProviderSchema.safeParse(provider);
		if (!parsed.success) {
			throw new AppError(
				"BAD_REQUEST",
				`The ${provider.kind} DNS provider is not valid: ${parsed.error.issues.map((i) => i.message).join("; ")}.`,
			);
		}
		if (kinds.has(provider.kind)) {
			throw new AppError("BAD_REQUEST", `Only one ${provider.kind} DNS provider fits on a node.`);
		}
		kinds.add(provider.kind);
	}
}

/** A workload whose domains need a DNS resolver the proxy was not started with is refused before anything changes. */
function assertDnsResolvers(edge: EdgeSettings, desired: DesiredWorkload): void {
	for (const resolver of desired.dnsResolvers) {
		if (!edge.dnsKinds.includes(resolver.kind)) {
			throw new AppError(
				"BAD_REQUEST",
				`The edge proxy has no ${resolver.kind} DNS resolver. Prepare the node again so it receives the provider, then deploy.`,
			);
		}
	}
}

/** True when anything answers HTTP on host:port, whatever the status. */
function answersHttp(host: string, port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const req = request({ host, port, path: "/", method: "GET", timeout: 1500 }, (res) => {
			res.resume();
			resolve(true);
		});
		req.on("timeout", () => req.destroy());
		req.on("error", () => resolve(false));
		req.end();
	});
}
