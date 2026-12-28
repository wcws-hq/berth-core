import type { V1Deployment, V1Pod } from "@kubernetes/client-node";
import { scopeName } from "@wcws/runtime";
import type { CanaryStatus, WorkloadPhase, WorkloadRef, WorkloadStatus } from "@wcws/shared";
import type { Ctx } from "./context";
import {
	ANNOTATIONS,
	CANARY_LABEL,
	DEPLOYMENT_LABEL,
	objectNames,
	workloadSelector,
} from "./names";
import { describeProblems, isPodReady, podName, podProblems } from "./pods";
import { podSelectorFor } from "./rollout";

const MESSAGE_MAX = 1900;

export async function listWorkloadDeployments(ctx: Ctx, ref: WorkloadRef): Promise<V1Deployment[]> {
	return ctx.api.list("Deployment", {
		namespace: scopeName(ref),
		labelSelector: workloadSelector(ref),
	});
}

/**
 * The Deployment serving traffic: the one the Service selects, else the primary, else the first.
 * The canary Deployment is never "active" on its own.
 */
export async function activeDeployment(
	ctx: Ctx,
	ref: WorkloadRef,
	deployments: V1Deployment[],
): Promise<V1Deployment | undefined> {
	const service = await ctx.api.get("Service", objectNames.primary(ref), scopeName(ref));
	const selected = service?.spec?.selector?.[DEPLOYMENT_LABEL];
	const candidates = deployments.filter((d) => d.metadata?.name !== objectNames.canary(ref));
	return (
		candidates.find((d) => d.metadata?.name === selected) ??
		candidates.find((d) => d.metadata?.name === objectNames.primary(ref)) ??
		candidates[0]
	);
}

function truncate(message: string): string {
	return message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX)}...` : message;
}

function result(
	ref: WorkloadRef,
	d: V1Deployment | undefined,
	phase: WorkloadPhase,
	ready: number,
	desired: number,
	message?: string,
): WorkloadStatus {
	return {
		workloadId: ref.workloadId,
		revisionId: d?.metadata?.annotations?.[ANNOTATIONS.revisionId],
		phase,
		readyReplicas: ready,
		desiredReplicas: desired,
		...(message ? { message: truncate(message) } : {}),
		updatedAt: new Date().toISOString(),
	};
}

function creatingContainers(pods: V1Pod[]): boolean {
	return pods.some((p) =>
		(p.status?.containerStatuses ?? []).some(
			(s) =>
				s.state?.waiting?.reason === "ContainerCreating" ||
				s.state?.waiting?.reason === "PodInitializing",
		),
	);
}

/** Restarts of every container of every pod; Kubernetes counts them per container status. */
function countRestarts(pods: V1Pod[]): number {
	return pods.reduce(
		(sum, p) =>
			sum + (p.status?.containerStatuses ?? []).reduce((n, s) => n + (s.restartCount ?? 0), 0),
		0,
	);
}

/** Pure mapping from Deployment and pod state to a WorkloadStatus (exported for tests). */
export function mapStatus(
	ref: WorkloadRef,
	d: V1Deployment | undefined,
	pods: V1Pod[],
): WorkloadStatus {
	const status = mapPhase(ref, d, pods);
	const restarts = countRestarts(pods);
	return restarts > 0 ? { ...status, restarts } : status;
}

function mapPhase(ref: WorkloadRef, d: V1Deployment | undefined, pods: V1Pod[]): WorkloadStatus {
	if (!d) return result(ref, d, "stopped", 0, 0, "Not deployed");
	const desired = d.spec?.replicas ?? 0;
	const ready = pods.filter(isPodReady).length;
	if (desired === 0) return result(ref, d, "stopped", 0, 0, "Scaled to zero");

	const problems = podProblems(pods);
	const conditions = d.status?.conditions ?? [];
	const replicaFailure = conditions.find((c) => c.type === "ReplicaFailure" && c.status === "True");
	const deadline = conditions.find(
		(c) => c.type === "Progressing" && c.reason === "ProgressDeadlineExceeded",
	);
	const complete =
		ready >= desired &&
		(d.status?.updatedReplicas ?? 0) >= desired &&
		(d.status?.replicas ?? 0) <= desired;
	if (complete) return result(ref, d, "running", ready, desired);

	// PSA and quota rejections never create a pod, so only the Deployment's conditions explain them.
	if (replicaFailure) {
		const detail = `${replicaFailure.reason ?? "ReplicaFailure"}: ${replicaFailure.message ?? "pods could not be created"}`;
		return result(ref, d, ready > 0 ? "degraded" : "failed", ready, desired, detail);
	}
	const failing = problems.filter((p) => p.fatal || p.pull);
	if (failing.length > 0) {
		return result(
			ref,
			d,
			ready > 0 ? "degraded" : "failed",
			ready,
			desired,
			describeProblems(failing),
		);
	}
	if (deadline) {
		return result(
			ref,
			d,
			ready > 0 ? "degraded" : "failed",
			ready,
			desired,
			deadline.message ?? "progress deadline exceeded",
		);
	}
	if (ready > 0) {
		const rolling =
			(d.status?.updatedReplicas ?? 0) < desired || (d.status?.replicas ?? 0) > desired;
		return result(
			ref,
			d,
			rolling ? "starting" : "degraded",
			ready,
			desired,
			rolling ? "Rolling update in progress" : `${ready}/${desired} replicas ready`,
		);
	}
	if (problems.length > 0) return result(ref, d, "pending", 0, desired, describeProblems(problems));
	if (pods.length === 0)
		return result(ref, d, "pending", 0, desired, "Waiting for pods to be created");
	if (creatingContainers(pods))
		return result(ref, d, "pulling", 0, desired, "Pulling image and creating containers");
	if (pods.some((p) => p.status?.phase === "Running")) {
		return result(
			ref,
			d,
			"starting",
			0,
			desired,
			`Waiting for ${podName(pods[0] ?? {})} to pass its health check`,
		);
	}
	return result(ref, d, "pending", 0, desired, "Waiting for pods to start");
}

async function livePods(ctx: Ctx, ref: WorkloadRef, deployment: string): Promise<V1Pod[]> {
	const pods = await ctx.api.list("Pod", {
		namespace: scopeName(ref),
		labelSelector: podSelectorFor(ref, deployment),
	});
	return pods.filter((p) => !p.metadata?.deletionTimestamp);
}

/** The canary a stepped rollout holds next to the stable Deployment, with the health of its pods. */
async function canaryStatus(
	ctx: Ctx,
	ref: WorkloadRef,
	deployments: V1Deployment[],
): Promise<CanaryStatus | undefined> {
	const canary = deployments.find(
		(d) =>
			d.metadata?.name === objectNames.canary(ref) && d.metadata.labels?.[CANARY_LABEL] === "true",
	);
	const revisionId = canary?.metadata?.annotations?.[ANNOTATIONS.revisionId];
	if (!canary || !revisionId) return undefined;
	const s = mapStatus(ref, canary, await livePods(ctx, ref, objectNames.canary(ref)));
	return {
		revisionId,
		phase: s.phase,
		readyReplicas: s.readyReplicas,
		desiredReplicas: s.desiredReplicas,
		...(s.message ? { message: s.message } : {}),
	};
}

export async function workloadStatus(ctx: Ctx, ref: WorkloadRef): Promise<WorkloadStatus> {
	const deployments = await listWorkloadDeployments(ctx, ref);
	const active = await activeDeployment(ctx, ref, deployments);
	const canary = await canaryStatus(ctx, ref, deployments);
	if (!active)
		return {
			...result(ref, undefined, "stopped", 0, 0, "Not deployed"),
			...(canary ? { canary } : {}),
		};
	const name = active.metadata?.name ?? objectNames.primary(ref);
	const status = mapStatus(ref, active, await livePods(ctx, ref, name));
	return canary ? { ...status, canary } : status;
}
