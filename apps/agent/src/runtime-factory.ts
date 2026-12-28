import { isIP } from "node:net";
import type { Runtime } from "@wcws/runtime";
import type { ExternalEdge } from "@wcws/runtime-docker";
import type { AgentConfig } from "./config";

export type RuntimeSelection = Pick<
	AgentConfig,
	"runtime" | "kubeconfigPath" | "kubeContext" | "inCluster"
> & {
	/** The control plane's gateway address. Known once the node is enrolled; its host name is the control plane's own address. */
	gatewayUrl?: string;
};

/**
 * The host address the edge proxy listens on, from WCWS_EDGE_BIND. Unset keeps the runtime default (loopback), which is
 * right for a developer machine. A server that serves visitors sets 0.0.0.0 (the installed systemd unit does).
 */
export function edgeBindAddress(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const value = env.WCWS_EDGE_BIND?.trim();
	if (!value) return undefined;
	if (isIP(value) === 0) {
		throw new Error(`WCWS_EDGE_BIND must be an IP address such as 0.0.0.0, got "${value}"`);
	}
	return value;
}

const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * The proxy container to use instead of creating one, from WCWS_EDGE_EXTERNAL_CONTAINER. Only a single-server install
 * sets it (the installer writes it into the agent's systemd unit); it is never guessed from the machine. The control
 * plane's own host name is reserved so no app can claim it.
 */
export function externalEdge(
	env: NodeJS.ProcessEnv,
	gatewayUrl: string | undefined,
): ExternalEdge | undefined {
	const container = env.WCWS_EDGE_EXTERNAL_CONTAINER?.trim();
	if (!container) return undefined;
	if (!CONTAINER_NAME_RE.test(container)) {
		throw new Error(
			`WCWS_EDGE_EXTERNAL_CONTAINER must be a container name such as wcws-control-traefik, got "${container}"`,
		);
	}
	if (edgeBindAddress(env) !== undefined) {
		throw new Error(
			"WCWS_EDGE_EXTERNAL_CONTAINER and WCWS_EDGE_BIND cannot both be set: the external proxy publishes its own ports, and WCWS_EDGE_BIND would start a second proxy on 80 and 443.",
		);
	}
	return { container, reservedHosts: gatewayUrl ? [new URL(gatewayUrl).hostname] : [] };
}

/**
 * The driver is chosen at runtime from the enrollment record, and the Kubernetes client is
 * large, so each driver is imported only on the node type that needs it.
 */
export async function createRuntime(
	selection: RuntimeSelection,
	dataDir: string,
): Promise<Runtime> {
	if (selection.runtime === "docker") {
		const { DockerRuntime } = await import("@wcws/runtime-docker");
		const external = externalEdge(process.env, selection.gatewayUrl);
		return new DockerRuntime({
			dataDir,
			// With an external proxy no bind address may be passed: the runtime refuses the combination.
			...(external ? { externalEdge: external } : { bindAddress: edgeBindAddress() }),
		});
	}
	if (process.env.WCWS_EDGE_EXTERNAL_CONTAINER?.trim()) {
		throw new Error("WCWS_EDGE_EXTERNAL_CONTAINER only applies to the docker runtime.");
	}
	const { K8sRuntime } = await import("@wcws/runtime-k8s");
	return K8sRuntime.create({
		kubeconfigPath: selection.kubeconfigPath,
		context: selection.kubeContext,
		inCluster: selection.inCluster,
	});
}
