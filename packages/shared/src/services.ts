import type { AgentEvent, Op } from "./protocol";
import type { WorkloadStatus } from "./spec";

export type StreamOp = Extract<Op, { kind: "stream.logs" | "stream.exec" }>;

export interface StreamHandle {
	write(data: string): void;
	resize(cols: number, rows: number): void;
	close(): void;
}

/**
 * The only way control-plane code talks to nodes. Implemented by the gateway module
 * (real sockets) and by test doubles. Errors are `AppError` with codes
 * AGENT_OFFLINE, AGENT_TIMEOUT or RUNTIME_ERROR.
 */
export interface AgentHub {
	isOnline(nodeId: string): boolean;
	/** Sign and send one op, resolve with the agent's result data. */
	call(
		nodeId: string,
		op: Op,
		opts?: { timeoutMs?: number; onEvent?: (event: AgentEvent) => void; signal?: AbortSignal },
	): Promise<unknown>;
	openStream(
		nodeId: string,
		op: StreamOp,
		handlers: {
			onData(channel: "stdout" | "stderr", data: string): void;
			onEnd(reason: string): void;
		},
	): Promise<StreamHandle>;
	onWorkloadStatus(listener: (nodeId: string, status: WorkloadStatus) => void): () => void;
}

export type DeployTrigger =
	| { type: "manual"; userId: string }
	| { type: "rollback"; userId: string }
	| { type: "template"; userId: string }
	| { type: "webhook"; providerId: string; deliveryId: string; commit?: string }
	| { type: "preview"; providerId: string; deliveryId: string; commit?: string };

/**
 * Deploy orchestration, implemented by the deploy module and consumed by webhooks,
 * templates and databases so they never duplicate rollout logic.
 */
export interface DeployEngine {
	deploy(input: { serviceId: string; trigger: DeployTrigger }): Promise<{ deploymentId: string }>;
	rollback(input: {
		serviceId: string;
		toRevisionId: string;
		trigger: DeployTrigger;
	}): Promise<{ deploymentId: string }>;
	restart(serviceId: string): Promise<void>;
	stop(serviceId: string): Promise<void>;
	start(serviceId: string): Promise<{ deploymentId: string }>;
	/**
	 * Remove the running workload from its node (does not delete the service row). `force` carries on
	 * when the node is offline, leaving the workload there.
	 */
	teardown(serviceId: string, opts: { purgeVolumes: boolean; force?: boolean }): Promise<void>;
	cancel(deploymentId: string): Promise<void>;
	/** Create (or update) an ephemeral preview service for a pull request and deploy it. */
	deployPreview(input: {
		serviceId: string;
		pullRequest: number;
		ref: string;
		commit?: string;
		trigger: DeployTrigger;
	}): Promise<{ deploymentId: string; serviceId: string }>;
	removePreview(input: { serviceId: string; pullRequest: number }): Promise<void>;
}
