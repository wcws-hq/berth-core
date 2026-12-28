import {
	type AgentEvent,
	AppError,
	type Op,
	type OpKind,
	type StreamHandle,
	type StreamOp,
	type WorkloadStatus,
} from "@wcws/shared";
import type { GatewayHub } from "./hub";

export type FakeCall = { nodeId: string; op: Op };

type OpHandler = (
	nodeId: string,
	op: Op,
	ctx: { emit(event: AgentEvent): void },
) => unknown | Promise<unknown>;

export type FakeStream = {
	nodeId: string;
	op: StreamOp;
	/** Everything the control plane wrote to the stream. */
	input: string[];
	resizes: Array<[number, number]>;
	closed: boolean;
	push(channel: "stdout" | "stderr", data: string): void;
	end(reason: string): void;
};

/**
 * In-memory stand-in for the gateway hub, for tests of modules that talk to nodes. Nodes are online
 * only when `setOnline` says so; ops are answered by per-kind handlers (default: an empty result).
 * Handlers may throw `AppError` to model agent failures.
 */
export class FakeHub implements GatewayHub {
	readonly calls: FakeCall[] = [];
	readonly streams: FakeStream[] = [];
	private readonly online = new Set<string>();
	private readonly handlers = new Map<OpKind, OpHandler>();
	private readonly listeners = new Set<(nodeId: string, status: WorkloadStatus) => void>();
	private readonly statuses = new Map<string, Map<string, WorkloadStatus>>();
	private readonly work = new Map<string, number>();
	/** Nodes whose work is on hold for an agent restart. */
	readonly held = new Set<string>();

	/** Pretend `count` commands are running on the node. */
	setWorking(nodeId: string, count: number): this {
		this.work.set(nodeId, count);
		return this;
	}

	working(nodeId: string): number {
		return this.work.get(nodeId) ?? 0;
	}

	holdWork(nodeId: string): () => void {
		this.held.add(nodeId);
		return () => void this.held.delete(nodeId);
	}

	setOnline(nodeId: string, online = true): this {
		if (online) this.online.add(nodeId);
		else this.online.delete(nodeId);
		return this;
	}

	/** Answer every op of `kind`. */
	handle(kind: OpKind, handler: OpHandler): this {
		this.handlers.set(kind, handler);
		return this;
	}

	callsOf(kind: OpKind): FakeCall[] {
		return this.calls.filter((c) => c.op.kind === kind);
	}

	emitStatus(nodeId: string, status: WorkloadStatus): void {
		const perNode = this.statuses.get(nodeId) ?? new Map<string, WorkloadStatus>();
		perNode.set(status.workloadId, status);
		this.statuses.set(nodeId, perNode);
		for (const listener of this.listeners) listener(nodeId, status);
	}

	isOnline(nodeId: string): boolean {
		return this.online.has(nodeId);
	}

	onlineNodeIds(): string[] {
		return [...this.online];
	}

	latestStatuses(nodeId: string): WorkloadStatus[] {
		return [...(this.statuses.get(nodeId)?.values() ?? [])];
	}

	disconnect(nodeId: string): void {
		this.online.delete(nodeId);
	}

	onWorkloadStatus(listener: (nodeId: string, status: WorkloadStatus) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async call(
		nodeId: string,
		op: Op,
		opts: { timeoutMs?: number; onEvent?: (event: AgentEvent) => void; signal?: AbortSignal } = {},
	): Promise<unknown> {
		if (!this.online.has(nodeId)) throw new AppError("AGENT_OFFLINE", "The node is offline.");
		opts.signal?.throwIfAborted();
		this.calls.push({ nodeId, op });
		const handler = this.handlers.get(op.kind);
		if (!handler) return {};
		return handler(nodeId, op, { emit: (event) => opts.onEvent?.(event) });
	}

	async openStream(
		nodeId: string,
		op: StreamOp,
		handlers: {
			onData(channel: "stdout" | "stderr", data: string): void;
			onEnd(reason: string): void;
		},
	): Promise<StreamHandle> {
		if (!this.online.has(nodeId)) throw new AppError("AGENT_OFFLINE", "The node is offline.");
		this.calls.push({ nodeId, op });
		const stream: FakeStream = {
			nodeId,
			op,
			input: [],
			resizes: [],
			closed: false,
			push: (channel, data) => {
				if (!stream.closed) handlers.onData(channel, data);
			},
			end: (reason) => {
				if (stream.closed) return;
				stream.closed = true;
				handlers.onEnd(reason);
			},
		};
		this.streams.push(stream);
		return {
			write: (data) => stream.input.push(data),
			resize: (cols, rows) => stream.resizes.push([cols, rows]),
			close: () => stream.end("closed"),
		};
	}
}
