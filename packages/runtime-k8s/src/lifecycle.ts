import { setTimeout as sleep } from "node:timers/promises";
import { getLogger } from "@wcws/logger";
import type { ApplyHooks } from "@wcws/runtime";
import { scopeName } from "@wcws/runtime";
import { AppError, type WorkloadRef } from "@wcws/shared";
import { isNotFound, type Kind } from "./api";
import type { Ctx } from "./context";
import { ANNOTATIONS, CANARY_LABEL, workloadSelector } from "./names";
import { waitForRollout } from "./rollout";
import { activeDeployment, listWorkloadDeployments } from "./status";

const log = getLogger("runtime-k8s");
const REMOVE_TIMEOUT_MS = 90_000;

/** Kinds deleted by selector, in dependency order: routing first, then workloads, then config. */
const REMOVED_KINDS: Kind[] = [
	"IngressRoute",
	"Ingress",
	"TraefikService",
	"Middleware",
	"Service",
	"NetworkPolicy",
	"Deployment",
	"Secret",
	"ConfigMap",
	"ServiceAccount",
];

async function deleteAll(ctx: Ctx, kind: Kind, namespace: string, selector: string): Promise<void> {
	let items: { metadata?: { name?: string } }[];
	try {
		items = await ctx.api.list(kind, { namespace, labelSelector: selector });
	} catch (e) {
		// CRD kinds are absent on clusters without Traefik; nothing to delete there.
		if (isNotFound(e)) return;
		throw e;
	}
	for (const item of items) {
		const name = item.metadata?.name;
		if (name)
			await ctx.api.delete(
				kind,
				name,
				namespace,
				kind === "Deployment" ? "Foreground" : "Background",
			);
	}
}

/**
 * Deletes every object of the workload and waits until its pods are gone. Volumes are kept unless
 * `purgeVolumes`. The environment namespace itself stays: other workloads and retained volumes live there.
 */
export async function removeWorkload(
	ctx: Ctx,
	ref: WorkloadRef,
	opts: { purgeVolumes: boolean },
): Promise<void> {
	const namespace = scopeName(ref);
	const selector = workloadSelector(ref);
	for (const kind of REMOVED_KINDS) await deleteAll(ctx, kind, namespace, selector);

	const deadline = Date.now() + REMOVE_TIMEOUT_MS;
	for (;;) {
		const [pods, deployments] = await Promise.all([
			ctx.api.list("Pod", { namespace, labelSelector: selector }),
			ctx.api.list("Deployment", { namespace, labelSelector: selector }),
		]);
		if (pods.length === 0 && deployments.length === 0) break;
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${ref.name} to terminate (${pods.length} pods left)`);
		}
		await sleep(ctx.cfg.pollMs);
	}
	if (opts.purgeVolumes) await deleteAll(ctx, "PersistentVolumeClaim", namespace, selector);
	log.info({ workload: ref.name, namespace, purgeVolumes: opts.purgeVolumes }, "workload removed");
}

export async function stopWorkload(ctx: Ctx, ref: WorkloadRef): Promise<void> {
	const namespace = scopeName(ref);
	for (const d of await listWorkloadDeployments(ctx, ref)) {
		const name = d.metadata?.name ?? "";
		await ctx.api.mergePatch("Deployment", name, namespace, { spec: { replicas: 0 } });
	}
}

/** Rolling restart of every Deployment of the workload; a stopped one is started again. */
export async function restartWorkload(ctx: Ctx, ref: WorkloadRef): Promise<void> {
	const namespace = scopeName(ref);
	const deployments = await listWorkloadDeployments(ctx, ref);
	if (deployments.length === 0) throw new Error(`workload ${ref.name} is not deployed`);
	for (const d of deployments) {
		const name = d.metadata?.name ?? "";
		const wanted = Number(d.metadata?.annotations?.[ANNOTATIONS.desiredReplicas] ?? "1");
		const replicas = (d.spec?.replicas ?? 0) === 0 ? Math.max(1, wanted) : (d.spec?.replicas ?? 1);
		await ctx.api.mergePatch("Deployment", name, namespace, {
			spec: {
				replicas,
				template: {
					metadata: {
						annotations: { "kubectl.kubernetes.io/restartedAt": new Date().toISOString() },
					},
				},
			},
		});
	}
	for (const d of deployments) {
		const name = d.metadata?.name ?? "";
		const result = await waitForRollout(ctx, {
			namespace,
			deployment: name,
			ref,
			timeoutMs: ctx.cfg.rolloutTimeoutSec * 1000,
			onProgress: () => undefined,
		});
		if (!result.ok) throw new Error(`restart of ${name} failed: ${result.reason}`);
	}
}

/** The merge patch `workload.scale` sends: the replica count and nothing else, so no pod template changes and no new revision rolls out. */
export function scalePatch(replicas: number): { spec: { replicas: number } } {
	return { spec: { replicas } };
}

/**
 * Autoscaling on Kubernetes: patch the Deployment that serves and wait until its pods are available. Kubernetes has
 * no waker, so a workload cannot be scaled to zero this way (that is `stop`), and a held canary is never scaled.
 */
export async function scaleWorkload(
	ctx: Ctx,
	ref: WorkloadRef,
	replicas: number,
	hooks: ApplyHooks,
): Promise<void> {
	if (replicas < 1) {
		throw new AppError(
			"BAD_REQUEST",
			"Kubernetes nodes cannot sleep a workload: nothing would answer requests and wake it. Keep at least one replica.",
		);
	}
	const deployments = await listWorkloadDeployments(ctx, ref);
	if (deployments.some((d) => d.metadata?.labels?.[CANARY_LABEL] === "true")) {
		throw new AppError(
			"CONFLICT",
			`Workload ${ref.name} holds a canary: it cannot be scaled until the rollout is decided.`,
		);
	}
	const active = await activeDeployment(ctx, ref, deployments);
	const name = active?.metadata?.name;
	if (!name) throw new AppError("NOT_FOUND", `Workload ${ref.name} is not deployed.`);
	const namespace = scopeName(ref);
	await ctx.api.mergePatch("Deployment", name, namespace, scalePatch(replicas));
	hooks.onProgress(`Scaling ${name} to ${replicas} replica(s).`);
	const result = await waitForRollout(ctx, {
		namespace,
		deployment: name,
		ref,
		timeoutMs: ctx.cfg.rolloutTimeoutSec * 1000,
		signal: hooks.signal,
		onProgress: hooks.onProgress,
	});
	if (!result.ok) throw new AppError("RUNTIME_ERROR", `Scaling ${name} failed: ${result.reason}`);
}
