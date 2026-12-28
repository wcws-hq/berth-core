import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import type { RuntimeKind } from "@wcws/shared";
import type { StatusTone } from "@/ui/status-dot";

export type NodeItem = inferRouterOutputs<AppRouter>["node"]["get"];
export type NodeStatus = NodeItem["status"];

export const RUNTIME_LABEL: Record<RuntimeKind, string> = {
	docker: "Docker",
	kubernetes: "Kubernetes",
};

export const STATUS_META: Record<NodeStatus, { label: string; tone: StatusTone }> = {
	online: { label: "Online", tone: "success" },
	offline: { label: "Offline", tone: "danger" },
	pending: { label: "Waiting for first connection", tone: "warn" },
	revoked: { label: "Revoked", tone: "muted" },
};

const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./~-]+$/;

/** Single-quote an argument for a POSIX shell unless it is plainly safe. */
export function shellQuote(value: string): string {
	if (SAFE_ARG.test(value)) return value;
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Always single-quoted, for values that must stay quoted even when they look plain (the join token). */
export function shellQuoteAlways(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface JoinOptions {
	kubeconfig: string;
	context: string;
}

export const DEFAULT_KUBECONFIG = "~/.kube/config";

/**
 * The exact commands that turn a join token into a running agent. The token goes in the environment
 * (`WCWS_JOIN_TOKEN`) so it is not an argument other users of the machine can read in the process
 * list. `~` is left unquoted so the user's shell expands it; every other value is quoted.
 */
export function joinCommands(
	token: string,
	runtime: RuntimeKind,
	options: JoinOptions,
): { enroll: string; run: string } {
	const parts = [
		`WCWS_JOIN_TOKEN=${shellQuoteAlways(token)}`,
		"wcws-agent",
		"enroll",
		"--runtime",
		runtime,
	];
	if (runtime === "kubernetes") {
		const path = options.kubeconfig.trim() || DEFAULT_KUBECONFIG;
		parts.push(
			"--kubeconfig",
			path.startsWith("~/") ? `~/${shellQuote(path.slice(2))}` : shellQuote(path),
		);
		const context = options.context.trim();
		if (context) parts.push("--context", shellQuote(context));
	}
	return { enroll: parts.join(" "), run: "wcws-agent run" };
}

/** "just now" up to "3d ago"; a node that never connected says so. */
export function heartbeatLabel(lastSeenAt: string | null, now: number): string {
	if (!lastSeenAt) return "Never connected";
	const age = Math.max(0, now - Date.parse(lastSeenAt));
	if (Number.isNaN(age)) return "Unknown";
	const seconds = Math.floor(age / 1000);
	if (seconds < 10) return "just now";
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.floor(hours / 24)}d ago`;
}

/** The line under a server's title: "Last seen 12s ago", or that the server never connected. */
export function lastSeenText(lastSeenAt: string | null, now: number): string {
	const label = heartbeatLabel(lastSeenAt, now);
	return lastSeenAt ? `Last seen ${label}` : label;
}

/** Minutes and seconds left on a join token, or null once it has expired. */
export function tokenCountdown(expiresAt: string, now: number): string | null {
	const left = Date.parse(expiresAt) - now;
	if (Number.isNaN(left) || left <= 0) return null;
	const totalSeconds = Math.ceil(left / 1000);
	const m = Math.floor(totalSeconds / 60);
	const s = totalSeconds % 60;
	return `${m}:${String(s).padStart(2, "0")}`;
}

export interface NodeFacts {
	hostname?: string;
	os?: string;
	arch?: string;
	cpus?: number;
	memoryMiB?: number;
	runtimeVersion?: string;
	clusterName?: string;
	kubernetesVersion?: string;
}

/** The agent reports `info` as loose JSON; keep only fields of the right type. */
export function nodeFacts(info: Record<string, unknown>): NodeFacts {
	const text = (key: string) => (typeof info[key] === "string" ? (info[key] as string) : undefined);
	const num = (key: string) => (typeof info[key] === "number" ? (info[key] as number) : undefined);
	const facts: NodeFacts = {};
	const entries: [keyof NodeFacts, string | number | undefined][] = [
		["hostname", text("hostname")],
		["os", text("os")],
		["arch", text("arch")],
		["cpus", num("cpus")],
		["memoryMiB", num("memoryMiB")],
		["runtimeVersion", text("runtimeVersion")],
		["clusterName", text("clusterName")],
		["kubernetesVersion", text("kubernetesVersion")],
	];
	for (const [key, value] of entries) {
		if (value !== undefined) (facts as Record<string, string | number>)[key] = value;
	}
	return facts;
}

const CAPABILITY_LABEL: Record<string, string> = {
	deploy: "Deploy",
	build: "Build",
	scan: "Image scan",
	exec: "Terminal",
	backup: "Backups",
	ingress: "Ingress",
};

export const capabilityLabel = (cap: string): string => CAPABILITY_LABEL[cap] ?? cap;

/** What `node.prepare` last recorded, in one line plus whether it needs attention. */
export function prepareSummary(prepare: NodeItem["prepare"]): { text: string; failed: boolean } {
	if (!prepare)
		return {
			text: "Not prepared yet. Preparation runs automatically after the first connection.",
			failed: false,
		};
	if (prepare.ok) {
		return {
			text: `Edge proxy ready on ports ${prepare.httpPort} (HTTP) and ${prepare.httpsPort} (HTTPS).`,
			failed: false,
		};
	}
	return { text: prepare.error ?? "Preparing the edge proxy failed.", failed: true };
}

/** The node a freshly minted join token turned into: same name, created after the token. */
export function findEnrolledNode<T extends { name: string; createdAt: string }>(
	nodes: readonly T[],
	name: string,
	since: number,
): T | undefined {
	return nodes.find((n) => n.name === name && Date.parse(n.createdAt) >= since - 5000);
}
