import { CommandVerificationError, ReplayGuard, verifyCommand } from "@wcws/crypto";
import { getLogger, scrubString, withLogContext } from "@wcws/logger";
import type { Runtime } from "@wcws/runtime";
import {
	type AgentCapability,
	type AgentMessage,
	type AgentResult,
	AppError,
	anyPruneTarget,
	ControlMessageSchema,
	type DesiredWorkload,
	evaluateDesiredWorkload,
	hasErrors,
	ImageCheckResultSchema,
	isAppError,
	MAX_FRAME_BYTES,
	NodeResourcesSchema,
	type Op,
	type OpKind,
	type PolicyContext,
	PruneResultSchema,
	registryMatchesImage,
	ScanResultSchema,
	type SignedCommand,
	VulnScanResultSchema,
	type WorkloadRef,
	type WorkloadStatus,
} from "@wcws/shared";
import { deleteBackup, probeDestination, runBackup, runRestore } from "./backup";
import { runVolumeBackup, runVolumeRestore } from "./backup/volume";
import type { Builder } from "./builder";
import { ExecLimiter, runExec } from "./exec";
import {
	fetchRegistryDigest,
	type RegistryTransport,
	systemRegistryTransport,
} from "./image-check";
import { type DumpOpener, pinnedSourceHosts } from "./import-job";
import { LogPacer } from "./log-pacer";
import { type ProbeNetwork, runProbe, systemProbeNetwork } from "./probe";
import type { WorkloadRegistry } from "./registry";
import { Scheduler, type SchedulerLimits } from "./scheduler";
import type { SelfUpdater } from "./self-update";
import { type StreamLimits, StreamTable } from "./streams";
import type { Transport } from "./transport";
import type { UploadFetcher } from "./upload";
import { assertNever, type Clock, errorMessage, truncate, withDeadline } from "./util";

/** Probes are cheap but each holds a socket; a node refuses more than this at once instead of queueing them. */
const MAX_CONCURRENT_PROBES = 16;
const log = getLogger("agent.dispatcher");

/** Registry credentials are only ever sent to the registry the image lives on. */
function assertPullAuthMatchesImage(auth: { server: string } | undefined, image: string): void {
	if (auth && !registryMatchesImage(auth.server, image)) {
		throw new AppError(
			"POLICY_VIOLATION",
			"The pull credentials are for a different registry than the image.",
		);
	}
}

const MAX_OUTBOX = 64;
const BUILD_LOG_LINE_MAX = 8192;
const DRAIN_GRACE_MS = 10_000;

export type DispatcherLimits = SchedulerLimits & {
	streams: StreamLimits;
	/** Per-op wall clock budget; the default table is below. */
	opTimeoutMs?: Partial<Record<OpKind, number>>;
	/** Concurrent `workload.exec` commands allowed per workload and across the agent. */
	exec?: { perWorkload: number; total: number };
};

export const DEFAULT_LIMITS: DispatcherLimits = {
	maxConcurrent: 4,
	maxPending: 256,
	streams: { maxStreams: 16, idleTimeoutMs: 15 * 60_000, maxBytes: 512 * 1024 * 1024 },
};

const DEFAULT_EXEC_LIMITS = { perWorkload: 2, total: 8 };

export type DispatcherDeps = {
	agentId: string;
	/** Fetches uploaded sources for builds. Absent on agents that cannot reach a gateway (tests). */
	uploads?: UploadFetcher;
	/** Opens uploaded database dumps for import jobs. Absent on agents that cannot reach a gateway (tests). */
	dumps?: DumpOpener;
	/** Stages a signed agent release for the systemd swap units. Absent where the agent cannot replace itself. */
	selfUpdate?: SelfUpdater;
	signingPublicKeyPem: string;
	runtime: Runtime;
	transport: Transport;
	clock: Clock;
	capabilities: ReadonlySet<AgentCapability>;
	policy: PolicyContext;
	dataDir: string;
	loadBuilder: () => Promise<Builder>;
	registry: WorkloadRegistry;
	limits: DispatcherLimits;
	/** Aborted on agent shutdown. */
	shutdown: AbortSignal;
	replay?: ReplayGuard;
	/** How `probe.run` reaches the network. Tests replace it; the agent uses the real one. */
	probeNetwork?: ProbeNetwork;
	/** How `image.check` reaches registries. Tests replace it; the agent uses the real one. */
	registryTransport?: RegistryTransport;
	/** Runs after `node.prepare` succeeded: the edge network exists now, so the waker can learn where to listen. */
	afterPrepare?: () => Promise<void>;
};

type OpOf<K extends OpKind> = Extract<Op, { kind: K }>;

/** `after` runs once the result frame is queued, so stream data never overtakes its ack. */
type Outcome = { data?: unknown; after?: () => void };

type OpContext = { signal: AbortSignal };

/** Exhaustive by type: adding an op kind without deciding its capability is a compile error. */
const REQUIRED_CAPABILITY: Record<OpKind, AgentCapability | null> = {
	"node.inspect": null,
	"node.prepare": "ingress",
	"workload.apply": "deploy",
	"workload.remove": "deploy",
	"workload.restart": "deploy",
	"workload.stop": "deploy",
	"workload.status": "deploy",
	"workload.containers": "deploy",
	"workload.canary.setWeight": "deploy",
	"workload.canary.promote": "deploy",
	"workload.canary.abort": "deploy",
	"workload.scale": "deploy",
	"workload.exec": "exec",
	"workload.release": "deploy",
	"stream.logs": "deploy",
	"stream.exec": "exec",
	"stream.close": null,
	"build.run": "build",
	"image.scan": "scan",
	"backup.run": "backup",
	"backup.restore": "backup",
	"backup.delete": "backup",
	"backup.probe": "backup",
	"node.resources": "deploy",
	"node.prune": "deploy",
	"volume.backup": "backup",
	"volume.restore": "backup",
	"agent.update": "update",
	"probe.run": "probe",
	"image.check": "imageCheck",
	"image.vulnScan": "imageScan",
	"job.import": "deploy",
	"job.cancel": "deploy",
};

const MINUTE = 60_000;
const DEFAULT_OP_TIMEOUT_MS: Record<OpKind, number> = {
	"node.inspect": 30_000,
	"node.prepare": 10 * MINUTE,
	"workload.apply": 30 * MINUTE,
	"workload.remove": 5 * MINUTE,
	"workload.restart": 5 * MINUTE,
	"workload.stop": 5 * MINUTE,
	"workload.status": 30_000,
	"workload.containers": 30_000,
	"workload.canary.setWeight": 60_000,
	"workload.canary.promote": 20 * MINUTE,
	"workload.canary.abort": 5 * MINUTE,
	"workload.scale": 10 * MINUTE,
	"workload.exec": 30 * MINUTE,
	"workload.release": 30 * MINUTE,
	"stream.logs": 30_000,
	"stream.exec": 30_000,
	"stream.close": 5_000,
	"build.run": 60 * MINUTE,
	"image.scan": 15 * MINUTE,
	"backup.run": 6 * 60 * MINUTE,
	"backup.restore": 6 * 60 * MINUTE,
	"backup.delete": 2 * MINUTE,
	"backup.probe": 2 * MINUTE,
	"node.resources": 2 * MINUTE,
	"node.prune": 30 * MINUTE,
	"volume.backup": 6 * 60 * MINUTE,
	"volume.restore": 6 * 60 * MINUTE,
	"agent.update": 20 * MINUTE,
	"probe.run": 45_000,
	"job.import": 6 * 60 * MINUTE,
	"job.cancel": 30_000,
	"image.check": 45_000,
	"image.vulnScan": 12 * MINUTE,
};

/** Operations that change a workload are serialised per workload id; everything else is lock-free. */
function lockKey(op: Op): string | null {
	switch (op.kind) {
		case "workload.apply":
			return op.workload.workloadId;
		case "workload.remove":
		case "workload.restart":
		case "workload.stop":
		case "workload.canary.setWeight":
		case "workload.canary.promote":
		case "workload.canary.abort":
		case "workload.scale":
		case "backup.run":
		case "backup.restore":
		case "volume.backup":
		case "volume.restore":
			return op.ref.workloadId;
		case "node.inspect":
		case "node.prepare":
		case "workload.status":
		case "workload.containers":
		case "stream.logs":
		case "stream.exec":
		case "workload.exec":
		case "workload.release":
		case "stream.close":
		case "build.run":
		case "image.scan":
		case "backup.delete":
		case "backup.probe":
		case "node.resources":
		case "job.import":
		case "job.cancel":
		case "probe.run":
		case "image.check":
		case "image.vulnScan":
			return null;
		case "node.prune":
			// Two prunes at once could race over the same candidates.
			return "node.prune";
		case "agent.update":
			// Two staged updates would fight over the same directory.
			return "agent.update";
		default:
			return assertNever(op);
	}
}

/** Heavy operations count against the global concurrency cap; cheap reads and stream setup do not. */
function isHeavy(kind: OpKind): boolean {
	switch (kind) {
		case "node.prepare":
		case "workload.apply":
		case "workload.remove":
		case "workload.restart":
		case "workload.stop":
		case "workload.scale":
		case "build.run":
		case "image.scan":
		case "image.vulnScan":
		case "backup.run":
		case "backup.restore":
		case "node.prune":
		case "volume.backup":
		case "volume.restore":
		case "agent.update":
			return true;
		case "node.inspect":
		case "workload.status":
		case "workload.containers":
		case "workload.canary.setWeight":
		case "workload.canary.promote":
		case "workload.canary.abort":
		case "stream.logs":
		case "stream.exec":
		case "workload.exec":
		case "workload.release":
		case "stream.close":
		case "backup.delete":
		case "backup.probe":
		case "node.resources":
		case "job.import":
		case "job.cancel":
		case "probe.run":
		case "image.check":
			return false;
		default:
			return assertNever(kind);
	}
}

function refOf(w: DesiredWorkload): WorkloadRef {
	return {
		workloadId: w.workloadId,
		orgSlug: w.orgSlug,
		projectSlug: w.projectSlug,
		environmentSlug: w.environmentSlug,
		name: w.name,
	};
}

function toErrorResult(commandId: string, e: unknown): AgentResult {
	if (isAppError(e)) {
		return {
			type: "result",
			commandId,
			ok: false,
			error: { code: e.code, message: truncate(scrubString(e.message), 4000) },
		};
	}
	if (e instanceof Error && e.name === "AbortError") {
		return {
			type: "result",
			commandId,
			ok: false,
			error: { code: "INTERNAL", message: "The operation was cancelled." },
		};
	}
	// Engine errors can quote request bodies; scrub before they leave the node.
	return {
		type: "result",
		commandId,
		ok: false,
		error: { code: "RUNTIME_ERROR", message: truncate(scrubString(errorMessage(e)), 4000) },
	};
}

/** The command pipeline: validate, verify, gate, schedule, execute, reply. */
export class Dispatcher {
	private readonly scheduler: Scheduler;
	private readonly streams: StreamTable;
	private readonly replay: ReplayGuard;
	private readonly execLimiter: ExecLimiter;
	private probesRunning = 0;
	private readonly inflight = new Set<Promise<void>>();
	private outbox: AgentResult[] = [];

	constructor(private readonly deps: DispatcherDeps) {
		this.scheduler = new Scheduler(deps.limits);
		this.execLimiter = new ExecLimiter(deps.limits.exec ?? DEFAULT_EXEC_LIMITS);
		this.replay = deps.replay ?? new ReplayGuard();
		this.streams = new StreamTable(deps.limits.streams, deps.clock, {
			data: (streamId, seq, channel, data) =>
				deps.transport.send({ type: "event", event: "stream.data", streamId, seq, channel, data }),
			end: (streamId, reason) => {
				deps.transport
					.send({ type: "event", event: "stream.end", streamId, reason })
					.catch((e: unknown) =>
						log.debug({ streamId, err: errorMessage(e) }, "stream.end not delivered"),
					);
			},
		});
	}

	get openStreams(): number {
		return this.streams.size;
	}

	/** Entry point for every frame the control plane sends. */
	handleFrame(raw: string): void {
		if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) {
			log.warn("dropping an oversized frame");
			return;
		}
		let json: unknown;
		try {
			json = JSON.parse(raw);
		} catch {
			log.warn("dropping a frame that is not JSON");
			return;
		}
		const parsed = ControlMessageSchema.safeParse(json);
		if (!parsed.success) {
			log.warn(
				{ issues: parsed.error.issues.slice(0, 3).map((i) => i.path.join(".")) },
				"dropping a malformed frame",
			);
			return;
		}
		const message = parsed.data;
		switch (message.type) {
			case "command": {
				// Verify the frame as sent: the signature covers the signer's JSON, not our parsed copy.
				const rawCommand =
					typeof json === "object" && json !== null && "command" in json ? json.command : undefined;
				this.handleCommand(rawCommand);
				return;
			}
			case "stream.input":
				this.streams.input(message.streamId, message.data);
				return;
			case "stream.resize":
				this.streams.resize(message.streamId, message.cols, message.rows);
				return;
			default:
				assertNever(message);
		}
	}

	/** Re-delivers results that finished while the link was down. */
	onLinkUp(): void {
		const pending = this.outbox;
		this.outbox = [];
		for (const result of pending) void this.reply(result);
	}

	/** Streams and builds only make sense while someone is listening. */
	onLinkDown(): void {
		this.streams.closeAll("connection lost");
	}

	/** Cancel what can be cancelled and wait (bounded) for the rest. Call after aborting `shutdown`. */
	async drain(graceMs: number = DRAIN_GRACE_MS): Promise<void> {
		this.streams.closeAll("agent shutting down");
		if (this.inflight.size === 0) return;
		await withDeadline(
			Promise.allSettled([...this.inflight]),
			graceMs,
			"draining operations",
		).catch(() => {
			log.warn({ remaining: this.inflight.size }, "operations still running at shutdown");
		});
	}

	private handleCommand(rawCommand: unknown): void {
		let command: SignedCommand;
		try {
			command = verifyCommand(rawCommand, this.deps.signingPublicKeyPem, {
				agentId: this.deps.agentId,
				replay: this.replay,
				now: this.deps.clock.now(),
			});
		} catch (e) {
			// No reply: an answer to an unverified command could only help someone probing the agent.
			const reason = e instanceof CommandVerificationError ? e.reason : "unknown";
			log.warn({ reason }, "dropping a command that failed verification");
			return;
		}
		const work = withLogContext({ nodeId: this.deps.agentId }, () => this.execute(command));
		this.inflight.add(work);
		void work.finally(() => this.inflight.delete(work));
	}

	private async execute(command: SignedCommand): Promise<void> {
		const { op } = command;
		const needed = REQUIRED_CAPABILITY[op.kind];
		if (needed && !this.deps.capabilities.has(needed)) {
			log.warn(
				{ commandId: command.id, op: op.kind, capability: needed },
				"operation needs a capability this agent lacks",
			);
			await this.reply(
				toErrorResult(
					command.id,
					new AppError("FORBIDDEN", `This node does not have the "${needed}" capability enabled.`),
				),
			);
			return;
		}
		const timeoutMs = this.timeoutFor(op);
		try {
			// The budget starts when the operation does, not while it waits behind others.
			const outcome = await this.scheduler.run(
				{ key: lockKey(op), heavy: isHeavy(op.kind) },
				() => {
					const ctx: OpContext = {
						signal: AbortSignal.any([this.deps.shutdown, AbortSignal.timeout(timeoutMs)]),
					};
					return withDeadline(this.run(op, ctx), timeoutMs, op.kind);
				},
			);
			await this.reply({ type: "result", commandId: command.id, ok: true, data: outcome.data });
			outcome.after?.();
		} catch (e) {
			if (isAppError(e))
				log.warn({ commandId: command.id, op: op.kind, code: e.code }, "operation refused");
			else
				log.error({ commandId: command.id, op: op.kind, err: errorMessage(e) }, "operation failed");
			await this.reply(toErrorResult(command.id, e));
		}
	}

	private timeoutFor(op: Op): number {
		if (op.kind === "build.run") return op.timeoutSec * 1000 + MINUTE;
		// The op's own timeout fires first and yields a normal result with timedOut set.
		if (op.kind === "workload.exec") return op.timeoutSec * 1000 + 15_000;
		// The release command's own timeout fires first; the slack covers pulling the image before it runs.
		if (op.kind === "workload.release") return op.timeoutSec * 1000 + 25 * MINUTE;
		if (op.kind === "probe.run") return op.timeoutSec * 1000 + 5_000;
		if (op.kind === "job.import") return op.timeoutSec * 1000 + 25 * MINUTE;
		return this.deps.limits.opTimeoutMs?.[op.kind] ?? DEFAULT_OP_TIMEOUT_MS[op.kind];
	}

	private async reply(result: AgentResult): Promise<void> {
		try {
			await this.deps.transport.send(result);
		} catch {
			// Offline: keep it for the next connection rather than losing the outcome of real work.
			this.outbox.push(result);
			if (this.outbox.length > MAX_OUTBOX) this.outbox.shift();
		}
	}

	private run(op: Op, ctx: OpContext): Promise<Outcome> {
		switch (op.kind) {
			case "node.inspect":
				return this.nodeInspect();
			case "node.prepare":
				return this.nodePrepare(op);
			case "workload.apply":
				return this.workloadApply(op, ctx);
			case "workload.remove":
				return this.workloadRemove(op);
			case "workload.restart":
				return this.workloadRestart(op);
			case "workload.stop":
				return this.workloadStop(op);
			case "workload.status":
				return this.workloadStatus(op);
			case "workload.containers":
				return this.workloadContainers(op);
			case "workload.canary.setWeight":
				return this.canarySetWeight(op);
			case "workload.canary.promote":
				return this.canaryPromote(op, ctx);
			case "workload.canary.abort":
				return this.canaryAbort(op);
			case "workload.scale":
				return this.workloadScale(op, ctx);
			case "workload.exec":
				return this.workloadExec(op, ctx);
			case "workload.release":
				return this.workloadRelease(op, ctx);
			case "stream.logs":
				return this.streamLogs(op);
			case "stream.exec":
				return this.streamExec(op);
			case "stream.close":
				return this.streamClose(op);
			case "build.run":
				return this.buildRun(op, ctx);
			case "image.scan":
				return this.imageScan(op);
			case "backup.run":
				return this.backupRun(op, ctx);
			case "backup.restore":
				return this.backupRestore(op, ctx);
			case "backup.delete":
				return this.backupDelete(op, ctx);
			case "backup.probe":
				return this.backupProbe(op, ctx);
			case "node.resources":
				return this.nodeResources();
			case "node.prune":
				return this.nodePrune(op, ctx);
			case "volume.backup":
				return this.volumeBackup(op, ctx);
			case "volume.restore":
				return this.volumeRestore(op, ctx);
			case "agent.update":
				return this.agentUpdate(op, ctx);
			case "probe.run":
				return this.probeRun(op, ctx);
			case "job.import":
				return this.jobImport(op, ctx);
			case "job.cancel":
				return this.jobCancel(op);
			case "image.check":
				return this.imageCheck(op, ctx);
			case "image.vulnScan":
				return this.imageVulnScan(op);
			default:
				return assertNever(op);
		}
	}

	private async nodeInspect(): Promise<Outcome> {
		return { data: await this.deps.runtime.info() };
	}

	private async nodePrepare(op: OpOf<"node.prepare">): Promise<Outcome> {
		await this.deps.runtime.prepare(op.ingress);
		await this.deps.afterPrepare?.();
		return {};
	}

	private async workloadApply(op: OpOf<"workload.apply">, ctx: OpContext): Promise<Outcome> {
		const { workload } = op;
		assertPullAuthMatchesImage(workload.pullAuth, workload.image);
		this.assertWorkloadAllowed(workload);

		const ref = refOf(workload);
		this.deps.registry.add(ref);
		const emit = (phase: WorkloadStatus["phase"], message: string): void => {
			this.deps.transport.sendDroppable({
				type: "event",
				event: "workload.status",
				status: {
					workloadId: workload.workloadId,
					revisionId: workload.revisionId,
					phase,
					readyReplicas: 0,
					desiredReplicas: workload.spec.replicas,
					message: truncate(scrubString(message), 2000),
					updatedAt: new Date(this.deps.clock.now()).toISOString(),
				},
			});
		};
		emit("pending", "Apply started.");
		const status = await this.deps.runtime.apply(workload, {
			onProgress: (message) => emit("starting", message),
			signal: ctx.signal,
		});
		this.deps.transport.sendDroppable({ type: "event", event: "workload.status", status });
		return { data: status };
	}

	private async workloadRemove(op: OpOf<"workload.remove">): Promise<Outcome> {
		await this.deps.runtime.remove(op.ref, { purgeVolumes: op.purgeVolumes });
		this.deps.registry.remove(op.ref.workloadId);
		return {};
	}

	private async workloadRestart(op: OpOf<"workload.restart">): Promise<Outcome> {
		await this.deps.runtime.restart(op.ref);
		this.deps.registry.add(op.ref);
		return {};
	}

	private async workloadStop(op: OpOf<"workload.stop">): Promise<Outcome> {
		await this.deps.runtime.stop(op.ref);
		this.deps.registry.add(op.ref);
		return {};
	}

	private async workloadStatus(op: OpOf<"workload.status">): Promise<Outcome> {
		return { data: await this.deps.runtime.status(op.refs) };
	}

	private async canarySetWeight(op: OpOf<"workload.canary.setWeight">): Promise<Outcome> {
		return this.reportCanary(op.ref, await this.deps.runtime.canarySetWeight(op.ref, op.percent));
	}

	private async canaryPromote(
		op: OpOf<"workload.canary.promote">,
		ctx: OpContext,
	): Promise<Outcome> {
		const status = await this.deps.runtime.canaryPromote(op.ref, {
			onProgress: (message) => this.emitProgress(op.ref, message),
			signal: ctx.signal,
		});
		return this.reportCanary(op.ref, status);
	}

	private async canaryAbort(op: OpOf<"workload.canary.abort">): Promise<Outcome> {
		return this.reportCanary(op.ref, await this.deps.runtime.canaryAbort(op.ref));
	}

	private async workloadScale(op: OpOf<"workload.scale">, ctx: OpContext): Promise<Outcome> {
		const status = await this.deps.runtime.scale(op.ref, op.replicas, {
			onProgress: (message) => this.emitProgress(op.ref, message),
			signal: ctx.signal,
		});
		return this.reportCanary(op.ref, status);
	}

	private reportCanary(ref: WorkloadRef, status: WorkloadStatus): Outcome {
		this.deps.registry.add(ref);
		this.deps.transport.sendDroppable({ type: "event", event: "workload.status", status });
		return { data: status };
	}

	/** Progress of an operation that has no desired workload at hand (a promotion), as a droppable status event. */
	private emitProgress(ref: WorkloadRef, message: string): void {
		this.deps.transport.sendDroppable({
			type: "event",
			event: "workload.status",
			status: {
				workloadId: ref.workloadId,
				phase: "starting",
				readyReplicas: 0,
				desiredReplicas: 0,
				message: truncate(scrubString(message), 2000),
				updatedAt: new Date(this.deps.clock.now()).toISOString(),
			},
		});
	}

	private async workloadContainers(op: OpOf<"workload.containers">): Promise<Outcome> {
		return { data: { containers: await this.deps.runtime.containers(op.ref) } };
	}

	private async streamLogs(op: OpOf<"stream.logs">): Promise<Outcome> {
		const stream = this.streams.register(op.streamId, "logs", new AbortController());
		try {
			const output = this.deps.runtime.logs(op.ref, {
				tail: op.tail,
				follow: op.follow,
				signal: stream.abort.signal,
				...(op.containerId !== undefined ? { containerId: op.containerId } : {}),
				...(op.since !== undefined ? { since: op.since } : {}),
				...(op.timestamps !== undefined ? { timestamps: op.timestamps } : {}),
			});
			return {
				data: { streamId: op.streamId },
				after: () => void this.streams.pump(stream, output),
			};
		} catch (e) {
			this.streams.discard(op.streamId);
			throw e;
		}
	}

	private async streamExec(op: OpOf<"stream.exec">): Promise<Outcome> {
		const stream = this.streams.register(op.streamId, "exec", new AbortController());
		try {
			const session = await this.deps.runtime.exec(op.ref, op.command, {
				cols: op.cols,
				rows: op.rows,
			});
			stream.session = session;
			return {
				data: { streamId: op.streamId },
				after: () => void this.streams.pump(stream, session.output),
			};
		} catch (e) {
			this.streams.discard(op.streamId);
			throw e;
		}
	}

	private async streamClose(op: OpOf<"stream.close">): Promise<Outcome> {
		return { data: { closed: this.streams.close(op.streamId, "closed by the control plane") } };
	}

	/**
	 * The output lines of one command as droppable events of `kind`, scrubbed, at a pace the link carries
	 * (`LogPacer`). The caller flushes it when the command ends, so the last lines are on the wire before the result.
	 */
	private logLines(event: (line: string, ts: number) => AgentMessage): LogPacer {
		return new LogPacer((line) =>
			this.deps.transport.sendDroppable(
				event(truncate(scrubString(line), BUILD_LOG_LINE_MAX), this.deps.clock.now()),
			),
		);
	}

	private async buildRun(op: OpOf<"build.run">, ctx: OpContext): Promise<Outcome> {
		const builder = await this.deps.loadBuilder();
		// Nobody is listening to a build once the link drops, and the control plane retries it.
		const signal = AbortSignal.any([ctx.signal, this.deps.transport.linkSignal]);
		const lines = this.logLines((line, ts) => ({
			type: "event",
			event: "build.log",
			buildId: op.buildId,
			ts,
			line,
		}));
		try {
			const result = await builder.runBuild(op, {
				signal,
				onLog: (line) => lines.push(line),
				...(this.deps.uploads ? { provideUpload: this.deps.uploads } : {}),
			});
			return {
				data: { imageRef: result.imageRef, digest: result.digest, sizeBytes: result.sizeBytes },
			};
		} finally {
			lines.flush();
		}
	}

	private async imageScan(op: OpOf<"image.scan">): Promise<Outcome> {
		assertPullAuthMatchesImage(op.pullAuth, op.image);
		const builder = await this.deps.loadBuilder();
		return { data: ScanResultSchema.parse(await builder.scanImage(op)) };
	}

	private async imageCheck(op: OpOf<"image.check">, ctx: OpContext): Promise<Outcome> {
		assertPullAuthMatchesImage(op.pullAuth, op.image);
		const { runtime } = this.deps;
		if (!runtime.inspectImage) {
			throw new AppError("BAD_REQUEST", "This node has no local image store to check against.");
		}
		const [local, remoteDigest] = await Promise.all([
			runtime.inspectImage(op.image, op.ref),
			fetchRegistryDigest(op.image, {
				...(op.pullAuth ? { auth: op.pullAuth } : {}),
				transport: this.deps.registryTransport ?? systemRegistryTransport,
				signal: ctx.signal,
			}),
		]);
		const label = local.sourceLabel;
		return {
			data: ImageCheckResultSchema.parse({
				localDigests: local.digests.slice(0, 32),
				remoteDigest,
				sourceLabel: label !== null && label.length <= 512 ? label : null,
			}),
		};
	}

	private async imageVulnScan(op: OpOf<"image.vulnScan">): Promise<Outcome> {
		const { runtime } = this.deps;
		if (!runtime.inspectImage) {
			throw new AppError("BAD_REQUEST", "This node has no local image store to scan from.");
		}
		// The image the serving container was started from, which is not always the one the tag names now.
		const local = await runtime.inspectImage(op.image, op.ref);
		const builder = await this.deps.loadBuilder();
		return { data: VulnScanResultSchema.parse(await builder.scanLocalImage(local.id, op.image)) };
	}

	private async backupRun(op: OpOf<"backup.run">, ctx: OpContext): Promise<Outcome> {
		const result = await runBackup(op, {
			runtime: this.deps.runtime,
			dataDir: this.deps.dataDir,
			clock: this.deps.clock,
			signal: ctx.signal,
		});
		return { data: result };
	}

	private async backupRestore(op: OpOf<"backup.restore">, ctx: OpContext): Promise<Outcome> {
		await runRestore(op, {
			runtime: this.deps.runtime,
			dataDir: this.deps.dataDir,
			clock: this.deps.clock,
			signal: ctx.signal,
		});
		return {};
	}

	private async backupDelete(op: OpOf<"backup.delete">, ctx: OpContext): Promise<Outcome> {
		return { data: await deleteBackup(op, { dataDir: this.deps.dataDir, signal: ctx.signal }) };
	}

	private async workloadExec(op: OpOf<"workload.exec">, ctx: OpContext): Promise<Outcome> {
		const release = this.execLimiter.acquire(op.ref.workloadId);
		try {
			const result = await runExec(op, {
				runtime: this.deps.runtime,
				clock: this.deps.clock,
				signal: ctx.signal,
			});
			return { data: result };
		} finally {
			release();
		}
	}

	/**
	 * Runs a release command in a short-lived container made from the new image. Its output goes to the control plane
	 * as droppable `release.log` events, scrubbed. Nobody is listening once the link drops, and the deployment fails
	 * with it, so the container is killed then.
	 */
	private async workloadRelease(op: OpOf<"workload.release">, ctx: OpContext): Promise<Outcome> {
		const { workload } = op;
		assertPullAuthMatchesImage(workload.pullAuth, workload.image);
		this.assertWorkloadAllowed(workload);
		const lines = this.logLines((line, ts) => ({
			type: "event",
			event: "release.log",
			releaseId: op.releaseId,
			ts,
			line,
		}));
		try {
			const result = await this.deps.runtime.release(workload, {
				command: op.command,
				timeoutSec: op.timeoutSec,
				signal: AbortSignal.any([ctx.signal, this.deps.transport.linkSignal]),
				onLog: (line) => lines.push(line),
			});
			return { data: result };
		} finally {
			lines.flush();
		}
	}

	/**
	 * Runs one phase of a database import in a short-lived container. The node resolves the source host itself and
	 * checks every address (`pinnedSourceHosts`), so a compromised control plane cannot point a job at cloud metadata
	 * and a name cannot be swapped between the check and the connection. A dump file is fetched from the gateway with
	 * the grant in the command and checked against the size and digest signed into it. Output goes to the control
	 * plane as droppable `job.log` events, scrubbed; when the link drops nobody is listening and the import is
	 * reported failed, so the container is killed then.
	 */
	private async jobImport(op: OpOf<"job.import">, ctx: OpContext): Promise<Outcome> {
		const extraHosts = await pinnedSourceHosts(
			this.deps.probeNetwork ?? systemProbeNetwork,
			op.source,
		);
		const { dumps } = this.deps;
		const fetch = op.dump?.fetch;
		if (fetch && !dumps) {
			throw new AppError("BAD_REQUEST", "This agent cannot download dump files.");
		}
		const lines = this.logLines((line, ts) => ({
			type: "event",
			event: "job.log",
			jobId: op.jobId,
			ts,
			line,
		}));
		try {
			const result = await this.deps.runtime.importJob(
				{
					jobId: op.jobId,
					phase: op.phase,
					ref: op.ref,
					image: op.image,
					command: op.command,
					env: op.env,
					extraHosts,
					workVolume: op.workVolume,
					...(op.dump
						? {
								dump: {
									volumeId: op.dump.volumeId,
									keep: op.dump.keep,
									...(fetch && dumps
										? {
												fetch: {
													sizeBytes: fetch.sizeBytes,
													open: (signal: AbortSignal) => dumps(fetch, signal),
												},
											}
										: {}),
								},
							}
						: {}),
					memoryMiB: op.memoryMiB,
					timeoutSec: op.timeoutSec,
				},
				{
					signal: AbortSignal.any([ctx.signal, this.deps.transport.linkSignal]),
					onLog: (line) => lines.push(line),
				},
			);
			return { data: result };
		} finally {
			lines.flush();
		}
	}

	private async jobCancel(op: OpOf<"job.cancel">): Promise<Outcome> {
		return { data: { canceled: await this.deps.runtime.cancelJob(op.jobId) } };
	}

	/**
	 * Defence in depth: the control plane already checked, but a compromised one must not get past the node.
	 * Baseline is only accepted when the node's config says so or the workload's own namespace profile is baseline.
	 */
	private assertWorkloadAllowed(workload: DesiredWorkload): void {
		const violations = evaluateDesiredWorkload(workload, this.deps.policy);
		for (const v of violations.filter((x) => x.severity === "warn")) {
			log.warn({ workloadId: workload.workloadId, code: v.code, path: v.path }, "policy warning");
		}
		if (hasErrors(violations)) {
			const summary = violations
				.filter((v) => v.severity === "error")
				.map((v) => `${v.code} at ${v.path}: ${v.message}`)
				.join(" ");
			throw new AppError("POLICY_VIOLATION", truncate(summary, 3500), { violations });
		}
	}

	private async probeRun(op: OpOf<"probe.run">, ctx: OpContext): Promise<Outcome> {
		if (this.probesRunning >= MAX_CONCURRENT_PROBES) {
			throw new AppError("RATE_LIMITED", "This node is running as many probes as it allows.");
		}
		this.probesRunning++;
		try {
			const result = await runProbe(op, {
				network: this.deps.probeNetwork ?? systemProbeNetwork,
				clock: this.deps.clock,
				signal: ctx.signal,
			});
			return { data: result };
		} finally {
			this.probesRunning--;
		}
	}

	private async backupProbe(op: OpOf<"backup.probe">, ctx: OpContext): Promise<Outcome> {
		return { data: await probeDestination(op, { dataDir: this.deps.dataDir, signal: ctx.signal }) };
	}

	private async agentUpdate(op: OpOf<"agent.update">, ctx: OpContext): Promise<Outcome> {
		const { selfUpdate } = this.deps;
		if (!selfUpdate) {
			throw new AppError(
				"FORBIDDEN",
				"This agent cannot update itself: it was not installed with the update units (reinstall it with install-agent.sh from a current package).",
			);
		}
		return { data: await selfUpdate(op, ctx.signal) };
	}

	private async nodeResources(): Promise<Outcome> {
		return { data: NodeResourcesSchema.parse(await this.deps.runtime.resources()) };
	}

	private async nodePrune(op: OpOf<"node.prune">, ctx: OpContext): Promise<Outcome> {
		if (!anyPruneTarget(op.targets)) {
			throw new AppError("BAD_REQUEST", "Choose at least one kind of resource to clean up.");
		}
		if (op.targets.unusedVolumes && !op.dryRun && !op.confirm) {
			throw new AppError(
				"BAD_REQUEST",
				"Pruning unused volumes deletes data that no container uses right now. Confirm it explicitly.",
			);
		}
		// Build cache has no labels, so it can only be offered where this agent is the one building images.
		if (op.targets.buildCache && !this.deps.capabilities.has("build")) {
			throw new AppError(
				"BAD_REQUEST",
				"This node does not build images, so it has no build cache to clean up.",
			);
		}
		const result = await this.deps.runtime.prune({
			targets: op.targets,
			dryRun: op.dryRun,
			confirm: op.confirm,
			signal: ctx.signal,
		});
		log.info(
			{
				dryRun: op.dryRun,
				targets: op.targets,
				reclaimedBytes: result.reclaimedBytes,
				measured: result.measured,
				images: result.images.length,
				containers: result.containers.length,
				volumes: result.volumes.length,
			},
			"node cleanup finished",
		);
		return { data: PruneResultSchema.parse(result) };
	}

	private async volumeBackup(op: OpOf<"volume.backup">, ctx: OpContext): Promise<Outcome> {
		return {
			data: await runVolumeBackup(op, {
				runtime: this.deps.runtime,
				dataDir: this.deps.dataDir,
				clock: this.deps.clock,
				signal: ctx.signal,
			}),
		};
	}

	private async volumeRestore(op: OpOf<"volume.restore">, ctx: OpContext): Promise<Outcome> {
		await runVolumeRestore(op, {
			runtime: this.deps.runtime,
			dataDir: this.deps.dataDir,
			clock: this.deps.clock,
			signal: ctx.signal,
		});
		return {};
	}
}
