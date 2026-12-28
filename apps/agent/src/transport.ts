import type { AgentMessage } from "@wcws/shared";

/** What the command pipeline needs from the connection. Implemented by ConnectionManager. */
export interface Transport {
	/** Resolves once the frame is flushed to the socket; rejects while offline. */
	send(message: AgentMessage): Promise<void>;
	/** Best effort: silently dropped while offline or when the socket is backed up. */
	sendDroppable(message: AgentMessage): void;
	/** Aborted when the current link goes away (already aborted while offline). */
	readonly linkSignal: AbortSignal;
}
