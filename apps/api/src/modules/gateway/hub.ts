import { buildCommand, signCommand } from "@wcws/crypto";
import { getLogger } from "@wcws/logger";
import {
	type AgentEvent,
	type AgentHub,
	type AgentMessage,
	type AgentResult,
	AppError,
	MAX_FRAME_BYTES,
	type Op,
	type OpKind,
	OpSchema,
	type StreamHandle,
	type StreamOp,
	type WorkloadStatus,
} from "@wcws/shared";

const log = getLogger("gateway.hub");

const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const STREAM_OPEN_TIMEOUT_MS = 30_000;
const STREAM_CLOSE_TIMEOUT_MS = 5_000;

/**
 * Commands that only read or stop something. Cutting one off loses nothing, so they do not make a node busy and they
 * are still sent while its agent restarts for an update. A kind missing here counts as work, which is the safe side.
 */
const HARMLESS: Partial<Record<OpKind, true>> = {
	"node.inspect": true,
	"node.resources": true,
	"workload.status": true,
	"workload.containers": true,
	"probe.run": true,
	"image.check": true,
	"backup.probe": true,
	"job.cancel": true,
	"stream.close": true,
};

export type HubLimits = {
	/** Commands in flight per node. */
	maxPending: number;
	/** Open log/exec streams per node. */
	maxStreams: number;
	/** Unsent bytes on a node's socket above which new commands are refused. */
	maxBufferedBytes: number;
	/** Distinct workload ids whose status is kept per node. */
	maxStatuses: number;
};

const DEFAULT_HUB_LIMITS: HubLimits = {
	maxPending: 128,
	maxStreams: 32,
	maxBufferedBytes: 16 * 1024 * 1024,
	maxStatuses: 2048,
};

/** The transport the hub writes to. The server wraps a WebSocket; tests may use anything. */
export interface AgentLink {
	/** Throws when the link is not open. */
	send(frame: string): void;
	close(code: number, reason: string): void;
	readonly bufferedAmount: number;
}

/** Hub surface used by the gateway server and the node module on top of what other modules see. */
export interface GatewayHub extends AgentHub {
	/** Close the node's socket (revoke, delete). No-op when it is not connected. */
	disconnect(nodeId: string, reason: string): void;
	onlineNodeIds(): string[];
	/** Last reported status per workload on this node. */
	latestStatuses(nodeId: string): WorkloadStatus[];
	/** Commands still running on the node that would be lost if its agent stopped now. */
	working(nodeId: string): number;
	/**
	 * The node's agent is about to restart for an update: refuse new work for it until it connects again, or `ms`
	 * have passed. Returns a function that lifts the hold early.
	 */
	holdWork(nodeId: string, ms: number): () => void;
}

type Pending = {
	kind: OpKind;
	resolve(data: unknown): void;
	reject(err: unknown): void;
	timer: NodeJS.Timeout;
	/** Which unsolicited events belong to this command (build logs, apply progress). */
	accepts?: (event: AgentEvent) => boolean;
	onEvent?: (event: AgentEvent) => void;
};

type StreamState = {
	kind: StreamOp["kind"];
	onData(channel: "stdout" | "stderr", data: string): void;
	onEnd(reason: string): void;
	ended: boolean;
};

class NodeSession {
	readonly pending = new Map<string, Pending>();
	readonly streams = new Map<string, StreamState>();
	readonly statuses = new Map<string, WorkloadStatus>();
	/** Deduplication of status changes: workload id to a fingerprint of the last published status. */
	readonly published = new Map<string, string>();

	constructor(readonly link: AgentLink) {}
}

const fingerprint = (s: WorkloadStatus): string =>
	JSON.stringify([s.revisionId, s.phase, s.readyReplicas, s.desiredReplicas, s.message]);

function acceptsFor(op: Op): ((event: AgentEvent) => boolean) | undefined {
	switch (op.kind) {
		case "build.run":
			return (e) => e.event === "build.log" && e.buildId === op.buildId;
		case "workload.apply":
			return (e) => e.event === "workload.status" && e.status.workloadId === op.workload.workloadId;
		case "workload.release":
			return (e) => e.event === "release.log" && e.releaseId === op.releaseId;
		case "job.import":
			return (e) => e.event === "job.log" && e.jobId === op.jobId;
		default:
			return undefined;
	}
}

/** What the connection handler gets back from `attach`; it feeds frames in and reports the socket closing. */
export type HubSession = {
	/** A validated message from the agent (anything except `hello`). */
	receive(message: AgentMessage): void;
	/** The socket is gone. Returns false when a newer connection already replaced this one (nothing to do). */
	detach(reason: string): boolean;
};

export class AgentHubImpl implements GatewayHub {
	private readonly sessions = new Map<string, NodeSession>();
	private readonly statusListeners = new Set<(nodeId: string, status: WorkloadStatus) => void>();
	private readonly held = new Map<string, NodeJS.Timeout>();
	private readonly limits: HubLimits;

	constructor(
		private readonly signingKeyPem: string,
		limits: Partial<HubLimits> = {},
	) {
		this.limits = { ...DEFAULT_HUB_LIMITS, ...limits };
	}

	isOnline(nodeId: string): boolean {
		return this.sessions.has(nodeId);
	}

	working(nodeId: string): number {
		const session = this.sessions.get(nodeId);
		if (!session) return 0;
		let count = 0;
		for (const pending of session.pending.values()) {
			if (!HARMLESS[pending.kind]) count++;
		}
		// Someone is typing in a terminal. A log view is only read and opens again by itself.
		for (const stream of session.streams.values()) {
			if (stream.kind === "stream.exec") count++;
		}
		return count;
	}

	holdWork(nodeId: string, ms: number): () => void {
		const lift = (): void => {
			clearTimeout(this.held.get(nodeId));
			this.held.delete(nodeId);
		};
		lift();
		const timer = setTimeout(lift, ms);
		timer.unref();
		this.held.set(nodeId, timer);
		return () => {
			if (this.held.get(nodeId) === timer) lift();
		};
	}

	onlineNodeIds(): string[] {
		return [...this.sessions.keys()];
	}

	latestStatuses(nodeId: string): WorkloadStatus[] {
		return [...(this.sessions.get(nodeId)?.statuses.values() ?? [])];
	}

	onWorkloadStatus(listener: (nodeId: string, status: WorkloadStatus) => void): () => void {
		this.statusListeners.add(listener);
		return () => this.statusListeners.delete(listener);
	}

	disconnect(nodeId: string, reason: string): void {
		const session = this.sessions.get(nodeId);
		if (!session) return;
		this.drop(nodeId, session, reason);
		try {
			session.link.close(1008, reason);
		} catch (err) {
			log.debug({ nodeId, err }, "closing the socket failed");
		}
	}

	/**
	 * Register a freshly authenticated connection for `nodeId`. A previous connection for the same
	 * node is closed first: there is exactly one live socket per node.
	 */
	attach(nodeId: string, link: AgentLink): HubSession {
		const previous = this.sessions.get(nodeId);
		if (previous) {
			this.drop(nodeId, previous, "replaced by a newer connection");
			try {
				previous.link.close(1000, "replaced by a newer connection");
			} catch (err) {
				log.debug({ nodeId, err }, "closing the replaced socket failed");
			}
		}
		// A new connection is the agent after its restart: work may be sent to it again.
		clearTimeout(this.held.get(nodeId));
		this.held.delete(nodeId);
		const session = new NodeSession(link);
		this.sessions.set(nodeId, session);
		return {
			receive: (message) => this.receive(nodeId, session, message),
			detach: (reason) => {
				if (this.sessions.get(nodeId) !== session) return false;
				this.drop(nodeId, session, reason);
				return true;
			},
		};
	}

	async call(
		nodeId: string,
		op: Op,
		opts: {
			timeoutMs?: number;
			onEvent?: (event: AgentEvent) => void;
			signal?: AbortSignal;
		} = {},
	): Promise<unknown> {
		const session = this.requireSession(nodeId);
		const parsed = OpSchema.parse(op);
		if (this.held.has(nodeId) && parsed.kind !== "agent.update" && !HARMLESS[parsed.kind]) {
			throw new AppError(
				"AGENT_OFFLINE",
				"The agent on this server is restarting for an update. Try again in a minute.",
				{ nodeId },
			);
		}
		if (session.pending.size >= this.limits.maxPending) {
			throw new AppError("RATE_LIMITED", "Too many commands are already running on this node.");
		}
		if (session.link.bufferedAmount > this.limits.maxBufferedBytes) {
			throw new AppError("RATE_LIMITED", "The node connection is backed up; try again shortly.");
		}
		opts.signal?.throwIfAborted();

		// Sign the parsed form so defaults are part of the signature the agent recomputes.
		const command = signCommand(buildCommand(nodeId, parsed), this.signingKeyPem);
		const frame = JSON.stringify({ type: "command", command });
		if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
			throw new AppError("BAD_REQUEST", "The command is too large to send to a node.");
		}
		const timeoutMs = opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

		return new Promise<unknown>((resolve, reject) => {
			const onAbort = () => {
				finish(() =>
					reject(
						opts.signal?.reason instanceof Error
							? opts.signal.reason
							: new DOMException("The command was cancelled.", "AbortError"),
					),
				);
			};
			const timer = setTimeout(
				() =>
					finish(() =>
						reject(
							new AppError(
								"AGENT_TIMEOUT",
								`The node did not answer ${parsed.kind} within ${Math.round(timeoutMs / 1000)}s.`,
								{ nodeId, commandId: command.id },
							),
						),
					),
				timeoutMs,
			);
			const finish = (settle: () => void): void => {
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				session.pending.delete(command.id);
				settle();
			};
			const pending: Pending = {
				kind: parsed.kind,
				resolve: (data) => finish(() => resolve(data)),
				reject: (err) => finish(() => reject(err)),
				timer,
				accepts: acceptsFor(parsed),
				onEvent: opts.onEvent,
			};
			session.pending.set(command.id, pending);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				session.link.send(frame);
			} catch (err) {
				log.warn({ nodeId, err }, "sending a command failed");
				pending.reject(new AppError("AGENT_OFFLINE", "The node connection is not open."));
			}
		});
	}

	async openStream(
		nodeId: string,
		op: StreamOp,
		handlers: {
			onData(channel: "stdout" | "stderr", data: string): void;
			onEnd(reason: string): void;
		},
	): Promise<StreamHandle> {
		const session = this.requireSession(nodeId);
		const { streamId } = op;
		if (session.streams.has(streamId))
			throw new AppError("CONFLICT", "This stream id is already open.");
		if (session.streams.size >= this.limits.maxStreams) {
			throw new AppError("RATE_LIMITED", "Too many open streams on this node.");
		}
		const state: StreamState = { kind: op.kind, ...handlers, ended: false };
		session.streams.set(streamId, state);
		const end = (reason: string): void => {
			if (state.ended) return;
			state.ended = true;
			session.streams.delete(streamId);
			try {
				handlers.onEnd(reason);
			} catch (err) {
				log.warn({ nodeId, streamId, err }, "stream end handler threw");
			}
		};
		try {
			await this.call(nodeId, op, { timeoutMs: STREAM_OPEN_TIMEOUT_MS });
		} catch (err) {
			state.ended = true;
			session.streams.delete(streamId);
			throw err;
		}
		const send = (message: Record<string, unknown>): void => {
			if (state.ended) return;
			try {
				session.link.send(JSON.stringify(message));
			} catch (err) {
				log.debug({ nodeId, streamId, err }, "stream frame not sent");
				end("connection lost");
			}
		};
		return {
			write: (data) => send({ type: "stream.input", streamId, data }),
			resize: (cols, rows) => send({ type: "stream.resize", streamId, cols, rows }),
			close: () => {
				if (state.ended) return;
				end("closed");
				this.call(
					nodeId,
					{ kind: "stream.close", streamId },
					{ timeoutMs: STREAM_CLOSE_TIMEOUT_MS },
				).catch((err: unknown) =>
					log.debug({ nodeId, streamId, err }, "stream.close not acknowledged"),
				);
			},
		};
	}

	private requireSession(nodeId: string): NodeSession {
		const session = this.sessions.get(nodeId);
		if (!session) throw new AppError("AGENT_OFFLINE", "The node is offline.", { nodeId });
		return session;
	}

	private drop(nodeId: string, session: NodeSession, reason: string): void {
		this.sessions.delete(nodeId);
		for (const pending of session.pending.values()) {
			pending.reject(
				new AppError("AGENT_OFFLINE", `The node disconnected (${reason}).`, { nodeId }),
			);
		}
		for (const state of [...session.streams.values()]) {
			state.ended = true;
			try {
				state.onEnd("connection lost");
			} catch (err) {
				log.warn({ nodeId, err }, "stream end handler threw");
			}
		}
		session.streams.clear();
	}

	private receive(nodeId: string, session: NodeSession, message: AgentMessage): void {
		switch (message.type) {
			case "result":
				this.onResult(nodeId, session, message);
				return;
			case "heartbeat":
				for (const status of message.statuses) this.noteStatus(nodeId, session, status);
				return;
			case "event":
				this.onEvent(nodeId, session, message);
				return;
			case "hello":
				// The server consumes the first hello; a second one is a protocol violation it handles.
				return;
		}
	}

	private onResult(nodeId: string, session: NodeSession, result: AgentResult): void {
		const pending = session.pending.get(result.commandId);
		if (!pending) {
			// Agents replay results that finished while the link was down; their callers already gave up.
			log.debug({ nodeId, commandId: result.commandId }, "result for an unknown command");
			return;
		}
		if (result.ok) {
			pending.resolve(result.data);
			return;
		}
		pending.reject(
			new AppError("RUNTIME_ERROR", result.error.message, { nodeId, agentCode: result.error.code }),
		);
	}

	private onEvent(nodeId: string, session: NodeSession, event: AgentEvent): void {
		switch (event.event) {
			case "stream.data": {
				const stream = session.streams.get(event.streamId);
				if (!stream || stream.ended) return;
				try {
					stream.onData(event.channel, event.data);
				} catch (err) {
					log.warn({ nodeId, streamId: event.streamId, err }, "stream data handler threw");
				}
				return;
			}
			case "stream.end": {
				const stream = session.streams.get(event.streamId);
				if (!stream || stream.ended) return;
				stream.ended = true;
				session.streams.delete(event.streamId);
				try {
					stream.onEnd(event.reason);
				} catch (err) {
					log.warn({ nodeId, streamId: event.streamId, err }, "stream end handler threw");
				}
				return;
			}
			case "workload.status":
				this.noteStatus(nodeId, session, event.status);
				break;
			case "build.log":
			case "release.log":
			case "job.log":
				break;
		}
		for (const pending of session.pending.values()) {
			if (!pending.onEvent || !pending.accepts?.(event)) continue;
			try {
				pending.onEvent(event);
			} catch (err) {
				log.warn({ nodeId, err }, "command event handler threw");
			}
		}
	}

	private noteStatus(nodeId: string, session: NodeSession, status: WorkloadStatus): void {
		if (
			!session.statuses.has(status.workloadId) &&
			session.statuses.size >= this.limits.maxStatuses
		) {
			log.warn({ nodeId, max: this.limits.maxStatuses }, "too many workloads reported, ignoring");
			return;
		}
		session.statuses.set(status.workloadId, status);
		const print = fingerprint(status);
		if (session.published.get(status.workloadId) === print) return;
		session.published.set(status.workloadId, print);
		for (const listener of this.statusListeners) {
			try {
				listener(nodeId, status);
			} catch (err) {
				log.warn({ nodeId, err }, "workload status listener threw");
			}
		}
	}
}

let installed: GatewayHub | null = null;

/** Called by the gateway on start (real hub) and by tests (`FakeHub`). Pass null to uninstall. */
export function installHub(hub: GatewayHub | null): void {
	installed = hub;
}

/** The hub other modules use to reach nodes. Throws when the gateway has not been started. */
export function getAgentHub(): AgentHub {
	return getGatewayHub();
}

function getGatewayHub(): GatewayHub {
	if (!installed) throw new AppError("INTERNAL", "The agent gateway is not running.");
	return installed;
}

/** The installed hub, or null (for read paths that should still work without a gateway). */
export function tryGetGatewayHub(): GatewayHub | null {
	return installed;
}
