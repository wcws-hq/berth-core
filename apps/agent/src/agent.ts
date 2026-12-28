import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readPinnedKeyTexts } from "@wcws/crypto";
import { getLogger } from "@wcws/logger";
import type { Runtime } from "@wcws/runtime";
import type { AgentCapability, AgentHello, PolicyContext } from "@wcws/shared";
import { AccessLogCollector, type CollectorOptions } from "./access-log";
import { type Builder, loadBuilder } from "./builder";
import {
	AGENT_FILES,
	AGENT_VERSION,
	type AgentConfig,
	type AgentIdentity,
	agentDir,
	writeState,
} from "./config";
import { type BackoffOptions, ConnectionManager, connectUrl, updateUrl } from "./connection";
import { DEFAULT_LIMITS, Dispatcher, type DispatcherLimits } from "./dispatcher";
import { downloadToFile } from "./download";
import { buildHeartbeat, NodeSampler } from "./heartbeat";
import { createDumpOpener } from "./import-job";
import { WorkloadRegistry } from "./registry";
import { createSelfUpdater } from "./self-update";
import { createUploadFetcher } from "./upload";
import { type Clock, errorMessage, systemClock, withDeadline } from "./util";
import { DEFAULT_WAKER_PORT, Waker, type WakerLimits } from "./waker";

const log = getLogger("agent");

const HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 1_000, capMs: 60_000, stableMs: 30_000 };
const INFO_DEADLINE_MS = 10_000;

function capabilitiesFor(
	config: Pick<AgentConfig, "enableBuild">,
	runtime: Pick<Runtime, "kind" | "sleep" | "inspectImage">,
	selfUpdate: boolean,
): AgentCapability[] {
	const caps: AgentCapability[] = ["deploy", "exec", "backup", "ingress", "probe"];
	if (config.enableBuild) caps.push("build", "scan");
	if (selfUpdate) caps.push("update");
	if (runtime.sleep) caps.push("sleep");
	if (runtime.inspectImage) caps.push("imageCheck", "imageScan");
	if (runtime.kind === "docker") caps.push("dumpImport");
	return caps;
}

export type AgentOptions = {
	identity: AgentIdentity;
	runtime: Runtime;
	dataDir: string;
	clock?: Clock;
	loadBuilder?: () => Promise<Builder>;
	random?: () => number;
	heartbeatIntervalMs?: number;
	backoff?: Partial<BackoffOptions>;
	limits?: Partial<DispatcherLimits>;
	accessLog?: Partial<CollectorOptions>;
	/** The waker that answers for sleeping services (Docker nodes). The port is the one the proxy dials. */
	waker?: { port?: number; limits?: Partial<WakerLimits> };
	/**
	 * Present only on a host install with the root-owned swap units (see deploy/agent): where the pinned release
	 * key(s) are. It turns on the `update` capability. Never set for an in-cluster agent.
	 */
	selfUpdate?: { keyFile: string; extraKeysDir?: string };
};

/** Wires identity, runtime, connection and command pipeline together. */
export class Agent {
	private readonly shutdown = new AbortController();
	private readonly connection: ConnectionManager;
	private readonly dispatcher: Dispatcher;
	private readonly registry: WorkloadRegistry;
	/** Read on every reconnect. */
	private credentials: { certPem: string; keyPem: string };
	private stopped: Promise<void> | null = null;
	private running: Promise<void> | null = null;
	private readonly collector: AccessLogCollector;
	private collecting: Promise<void> = Promise.resolve();
	private waker: Waker | undefined;
	private wakerStarting: Promise<void> | null = null;

	constructor(private readonly opts: AgentOptions) {
		const { identity, runtime, dataDir } = opts;
		const clock = opts.clock ?? systemClock;
		const policy: PolicyContext = { ...identity.config.policy };
		this.registry = new WorkloadRegistry(join(agentDir(dataDir), AGENT_FILES.workloads));
		this.credentials = { certPem: identity.certPem, keyPem: identity.keyPem };
		// Only a Linux Docker host has interface counters that describe its own traffic.
		const sampler = new NodeSampler(
			dataDir,
			runtime.kind === "docker" && process.platform === "linux",
		);

		this.connection = new ConnectionManager({
			url: connectUrl(identity.config.gatewayUrl),
			tls: () => ({
				cert: this.credentials.certPem,
				key: this.credentials.keyPem,
				ca: identity.caPem,
			}),
			buildHello: () => this.hello(),
			buildHeartbeat: () => buildHeartbeat({ runtime, registry: this.registry, sampler, clock }),
			handler: {
				onLinkUp: () => {
					this.dispatcher.onLinkUp();
					void this.ensureWaker();
					void this.recordState(true);
				},
				onFrame: (raw) => this.dispatcher.handleFrame(raw),
				onLinkDown: () => {
					this.dispatcher.onLinkDown();
					void this.recordState(false);
				},
			},
			heartbeatIntervalMs: opts.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
			backoff: { ...DEFAULT_BACKOFF, ...opts.backoff },
			random: opts.random ?? Math.random,
		});

		// Read per download, so a renewed certificate is picked up.
		const tls = () => ({
			ca: identity.caPem,
			cert: this.credentials.certPem,
			key: this.credentials.keyPem,
		});
		this.dispatcher = new Dispatcher({
			agentId: identity.config.agentId,
			signingPublicKeyPem: identity.signingPublicKeyPem,
			runtime,
			transport: this.connection,
			clock,
			capabilities: new Set(
				capabilitiesFor(identity.config, runtime, opts.selfUpdate !== undefined),
			),
			policy,
			dataDir,
			loadBuilder: opts.loadBuilder ?? loadBuilder,
			uploads: createUploadFetcher({ gatewayUrl: identity.config.gatewayUrl, tls }),
			dumps: createDumpOpener({ gatewayUrl: identity.config.gatewayUrl, tls }),
			selfUpdate: opts.selfUpdate && this.createSelfUpdate(opts.selfUpdate),
			registry: this.registry,
			limits: { ...DEFAULT_LIMITS, ...opts.limits },
			shutdown: this.shutdown.signal,
			afterPrepare: () => this.ensureWaker(),
		});

		this.collector = new AccessLogCollector(
			{ runtime, transport: this.connection, signal: this.shutdown.signal },
			opts.accessLog,
		);
	}

	private createSelfUpdate(keys: NonNullable<AgentOptions["selfUpdate"]>) {
		const { identity, dataDir } = this.opts;
		return createSelfUpdater({
			dir: join(dataDir, "updates"),
			currentVersion: AGENT_VERSION,
			loadKeys: () => readPinnedKeyTexts(keys.keyFile, keys.extraKeysDir),
			download: (grantId, file, dest, limits) =>
				downloadToFile(
					updateUrl(identity.config.gatewayUrl, grantId, file),
					{ ca: identity.caPem, cert: this.credentials.certPem, key: this.credentials.keyPem },
					dest,
					{ ...limits, what: "release file" },
				),
		});
	}

	get connected(): boolean {
		return this.connection.connected;
	}

	/** Resolves when the agent has been stopped. */
	start(): Promise<void> {
		this.running ??= (async () => {
			await this.registry.load();
			void this.ensureWaker();
			this.collecting = this.collector.start();
			void this.opts.runtime.maintain?.(this.shutdown.signal).catch((e: unknown) => {
				log.warn({ err: errorMessage(e) }, "runtime upkeep stopped");
			});
			await this.connection.start();
		})();
		return this.running;
	}

	/** Abort in-flight work, close the socket, and flush state. Safe to call repeatedly. */
	stop(): Promise<void> {
		this.stopped ??= (async () => {
			log.info("shutting down");
			this.shutdown.abort();
			await this.waker?.close();
			await this.dispatcher.drain();
			await this.collecting;
			await this.connection.stop();
			await this.registry.flush();
			await this.recordState(false);
		})();
		return this.stopped;
	}

	private async hello(): Promise<AgentHello> {
		const { identity, runtime } = this.opts;
		const info = await withDeadline(runtime.info(), INFO_DEADLINE_MS, "runtime info");
		return {
			type: "hello",
			protocol: 1,
			agentId: identity.config.agentId,
			agentVersion: AGENT_VERSION,
			runtime: runtime.kind,
			capabilities: capabilitiesFor(identity.config, runtime, this.opts.selfUpdate !== undefined),
			info,
		};
	}

	/**
	 * Start the waker once the runtime can say where it listens (a Docker node whose edge network exists). Safe to call
	 * again and again: it does nothing when the waker already listens. Failures are logged and retried at the next call
	 * (a node that was not prepared yet has no edge network), never thrown at the caller.
	 */
	private ensureWaker(): Promise<void> {
		this.wakerStarting ??= this.startWaker().finally(() => {
			this.wakerStarting = null;
		});
		return this.wakerStarting;
	}

	private async startWaker(): Promise<void> {
		const sleep = this.opts.runtime.sleep;
		if (!sleep || this.waker?.listening || this.shutdown.signal.aborted) return;
		const port = this.opts.waker?.port ?? DEFAULT_WAKER_PORT;
		const waker = new Waker({
			sleep,
			clock: this.opts.clock ?? systemClock,
			limits: this.opts.waker?.limits,
			onWoke: (status) =>
				this.connection.sendDroppable({ type: "event", event: "workload.status", status }),
		});
		try {
			const address = await sleep.wakerAddress(port);
			await waker.listen(address.bindHost, port);
			sleep.attach(address.proxyUrl);
			this.waker = waker;
			log.info({ bind: address.bindHost, port }, "waker listening");
		} catch (e) {
			await waker.close();
			log.warn({ err: errorMessage(e) }, "the waker could not start; services cannot sleep yet");
		}
	}

	private async recordState(connected: boolean): Promise<void> {
		try {
			await mkdir(agentDir(this.opts.dataDir), { recursive: true, mode: 0o700 });
			await writeState(this.opts.dataDir, {
				pid: process.pid,
				connected,
				since: new Date((this.opts.clock ?? systemClock).now()).toISOString(),
				version: AGENT_VERSION,
			});
		} catch (e) {
			log.debug({ err: errorMessage(e) }, "could not write agent state");
		}
	}
}
