import type { StatusTone } from "@/ui/status-dot";

type NodeRuntime = "docker" | "kubernetes";

/** What the service editor needs to know about a placement target. */
export interface NodeOption {
	id: string;
	name: string;
	runtime: NodeRuntime;
	status: "pending" | "online" | "offline" | "revoked";
	hostname: string | null;
	/** The server's public address when Berth knows it (the address its agent connects from), else null. */
	publicAddress?: string | null;
}

export interface NodeOptionsState {
	options: readonly NodeOption[];
	loading: boolean;
	error: unknown;
	/** False when the node list cannot be read (missing permission); the selector then asks for an id. */
	available: boolean;
}

export const NODE_STATUS_TONE: Record<NodeOption["status"], StatusTone> = {
	online: "success",
	pending: "warn",
	offline: "muted",
	revoked: "danger",
};

/** A node's display name, or its id when the list does not include it (revoked, no permission). */
export function nodeLabel(nodes: NodeOptionsState, id: string): string {
	return nodes.options.find((n) => n.id === id)?.name ?? id;
}
