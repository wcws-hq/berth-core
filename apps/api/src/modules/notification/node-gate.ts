import type { NotifiableEvent } from "../../events";

type NodeEvent = Extract<NotifiableEvent, { kind: "node.offline" | "node.online" }>;

/** Timer functions the gate uses; `set` returns an opaque handle that `clear` accepts. Tests drive it by hand. */
export type GateTimers = {
	set: (fn: () => void, ms: number) => unknown;
	clear: (handle: unknown) => void;
};

const SYSTEM_TIMERS: GateTimers = {
	set: (fn, ms) => {
		const timer = setTimeout(fn, ms);
		timer.unref();
		return timer;
	},
	clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Keeps flapping nodes quiet. A node that drops and reconnects within `graceMs` produces no notification at all;
 * a node that stays away produces one `node.offline`, and exactly one `node.online` when it returns (and none
 * for a node nobody was told about). Repeated offline signals for the same node are ignored.
 */
export class NodeEventGate {
	private readonly waiting = new Map<string, unknown>();
	private readonly announced = new Set<string>();

	constructor(
		private readonly emit: (event: NodeEvent) => void,
		private readonly graceMs: number,
		private readonly timers: GateTimers = SYSTEM_TIMERS,
	) {}

	offer(event: NodeEvent): void {
		const { nodeId } = event;
		if (event.kind === "node.offline") {
			if (this.waiting.has(nodeId) || this.announced.has(nodeId)) return;
			this.waiting.set(
				nodeId,
				this.timers.set(() => {
					this.waiting.delete(nodeId);
					this.announced.add(nodeId);
					this.emit(event);
				}, this.graceMs),
			);
			return;
		}
		if (this.waiting.has(nodeId)) {
			this.timers.clear(this.waiting.get(nodeId));
			this.waiting.delete(nodeId);
			return;
		}
		if (this.announced.delete(nodeId)) this.emit(event);
	}

	dispose(): void {
		for (const timer of this.waiting.values()) this.timers.clear(timer);
		this.waiting.clear();
	}
}
