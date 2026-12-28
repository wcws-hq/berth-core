import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCommand, generateSigningKeyPair, signCommand } from "@wcws/crypto";
import {
	AGENT_CAPABILITIES,
	type AgentCapability,
	type AgentEvent,
	type AgentMessage,
	type AgentResult,
	OpSchema,
	type PolicyContext,
	type ScanResult,
	type SignedCommand,
} from "@wcws/shared";
import type { Builder } from "../../src/builder";
import { DEFAULT_LIMITS, Dispatcher, type DispatcherLimits } from "../../src/dispatcher";
import type { RegistryTransport } from "../../src/image-check";
import type { DumpOpener } from "../../src/import-job";
import type { ProbeNetwork } from "../../src/probe";
import { WorkloadRegistry } from "../../src/registry";
import type { Transport } from "../../src/transport";
import type { Clock } from "../../src/util";
import { FakeRuntime } from "./fake-runtime";
import { type OpInput, waitUntil } from "./fixtures";

export class FakeTransport implements Transport {
	readonly sent: AgentMessage[] = [];
	readonly droppable: AgentMessage[] = [];
	online = true;
	private link = new AbortController();

	get linkSignal(): AbortSignal {
		return this.link.signal;
	}

	send(message: AgentMessage): Promise<void> {
		if (!this.online) return Promise.reject(new Error("offline"));
		this.sent.push(message);
		return Promise.resolve();
	}

	sendDroppable(message: AgentMessage): void {
		if (this.online) this.droppable.push(message);
	}

	goOffline(): void {
		this.online = false;
		this.link.abort();
	}

	goOnline(): void {
		this.online = true;
		this.link = new AbortController();
	}

	get results(): AgentResult[] {
		return this.sent.filter((m): m is AgentResult => m.type === "result");
	}

	/** Events of one kind, from the guaranteed and the droppable channels in arrival order. */
	events<E extends AgentEvent["event"]>(event: E): Array<Extract<AgentEvent, { event: E }>> {
		return [...this.sent, ...this.droppable].filter(
			(m): m is Extract<AgentEvent, { event: E }> => m.type === "event" && m.event === event,
		);
	}
}

export class FakeBuilder implements Builder {
	builds: Array<{ buildId: string; signal: AbortSignal }> = [];
	runBuildImpl: Builder["runBuild"] = async (op, hooks) => {
		hooks.onLog("Step 1/2 : FROM node:22-alpine");
		hooks.onLog(`pushing ${op.imageRef}`);
		return { imageRef: op.imageRef, digest: `sha256:${"a".repeat(64)}`, sizeBytes: 12345 };
	};
	scanImageImpl: Builder["scanImage"] = async () => ({
		critical: 0,
		high: 1,
		medium: 2,
		low: 3,
		top: [{ id: "CVE-2025-0001", pkg: "openssl", severity: "HIGH", fixedVersion: "3.0.14" }],
	});

	runBuild: Builder["runBuild"] = (op, hooks) => {
		this.builds.push({ buildId: op.buildId, signal: hooks.signal });
		return this.runBuildImpl(op, hooks);
	};
	scanImage = (op: Parameters<Builder["scanImage"]>[0]): Promise<ScanResult> =>
		this.scanImageImpl(op);
	vulnScans: Array<{ imageId: string; image: string }> = [];
	scanLocalImageImpl: Builder["scanLocalImage"] = async () => ({
		counts: { critical: 1, high: 2, medium: 0, low: 0 },
		fixable: { critical: 1, high: 0, medium: 0, low: 0 },
		findings: [
			{
				id: "CVE-2025-0002",
				pkg: "libc6",
				installedVersion: "2.36-9",
				fixedVersion: "2.36-10",
				severity: "critical",
				title: "Heap overflow",
			},
		],
		dbUpdatedAt: "2026-11-16T12:30:00.000Z",
	});
	scanLocalImage: Builder["scanLocalImage"] = (imageId, image) => {
		this.vulnScans.push({ imageId, image });
		return this.scanLocalImageImpl(imageId, image);
	};
}

export type HarnessOptions = {
	capabilities?: readonly AgentCapability[];
	limits?: Partial<DispatcherLimits>;
	policy?: PolicyContext;
	probeNetwork?: ProbeNetwork;
	registryTransport?: RegistryTransport;
	dumps?: DumpOpener;
};

/** A dispatcher wired to fakes, with helpers that sign commands the way the control plane does. */
export class Harness {
	readonly agentId = "nod_harness";
	readonly signing = generateSigningKeyPair();
	readonly runtime = new FakeRuntime();
	readonly transport = new FakeTransport();
	readonly builder = new FakeBuilder();
	readonly registry = new WorkloadRegistry(null);
	readonly shutdown = new AbortController();
	readonly clock: Clock & { t: number } = {
		t: 1_800_000_000_000,
		now() {
			return this.t;
		},
	};
	readonly dispatcher: Dispatcher;

	private constructor(
		readonly dataDir: string,
		opts: HarnessOptions,
	) {
		this.dispatcher = new Dispatcher({
			agentId: this.agentId,
			signingPublicKeyPem: this.signing.publicKeyPem,
			runtime: this.runtime,
			transport: this.transport,
			clock: this.clock,
			capabilities: new Set(opts.capabilities ?? AGENT_CAPABILITIES),
			policy: opts.policy ?? { allowBaselineProfile: true },
			dataDir,
			loadBuilder: async () => this.builder,
			registry: this.registry,
			limits: { ...DEFAULT_LIMITS, ...opts.limits },
			shutdown: this.shutdown.signal,
			...(opts.probeNetwork ? { probeNetwork: opts.probeNetwork } : {}),
			...(opts.registryTransport ? { registryTransport: opts.registryTransport } : {}),
			...(opts.dumps ? { dumps: opts.dumps } : {}),
		});
	}

	static async create(opts: HarnessOptions = {}): Promise<Harness> {
		return new Harness(await mkdtemp(join(tmpdir(), "wcws-agent-harness-")), opts);
	}

	async dispose(): Promise<void> {
		this.shutdown.abort();
		await this.dispatcher.drain(200);
		await rm(this.dataDir, { recursive: true, force: true });
	}

	sign(
		op: OpInput,
		opts: { agentId?: string; now?: number; privateKeyPem?: string } = {},
	): SignedCommand {
		return signCommand(
			buildCommand(opts.agentId ?? this.agentId, OpSchema.parse(op), opts.now ?? this.clock.now()),
			opts.privateKeyPem ?? this.signing.privateKeyPem,
		);
	}

	static frame(command: unknown): string {
		return JSON.stringify({ type: "command", command });
	}

	send(op: OpInput): SignedCommand {
		const command = this.sign(op);
		this.dispatcher.handleFrame(Harness.frame(command));
		return command;
	}

	async result(commandId: string, timeoutMs = 3_000): Promise<AgentResult> {
		await waitUntil(
			() => this.transport.results.some((r) => r.commandId === commandId),
			`result for ${commandId}`,
			timeoutMs,
		);
		const found = this.transport.results.find((r) => r.commandId === commandId);
		if (!found) throw new Error("unreachable");
		return found;
	}

	/** Send and wait for the result. */
	async run(op: OpInput): Promise<AgentResult> {
		return this.result(this.send(op).id);
	}
}
