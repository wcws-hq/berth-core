import type { V1Deployment } from "@kubernetes/client-node";
import { getLogger } from "@wcws/logger";
import { type ApplyHooks, LABELS, scopeName } from "@wcws/runtime";
import { AppError, type WorkloadRef, type WorkloadStatus } from "@wcws/shared";
import type { Ctx } from "./context";
import { pruneUnreferencedConfig, removeCanaryObjects, removeCanaryRouting } from "./ensure";
import { weightedLegs } from "./manifests/routing";
import {
	ANNOTATIONS,
	CANARY_LABEL,
	DEPLOYMENT_LABEL,
	objectNames,
	workloadSelector,
} from "./names";
import { waitForRollout } from "./rollout";
import { workloadStatus } from "./status";

const log = getLogger("runtime-k8s");

type Held = { deployment: V1Deployment; revisionId: string };

/** The held canary Deployment of a workload, or undefined when the workload has none. */
async function findHeld(ctx: Ctx, ref: WorkloadRef): Promise<Held | undefined> {
	const deployment = await ctx.api.get("Deployment", objectNames.canary(ref), scopeName(ref));
	const revisionId = deployment?.metadata?.annotations?.[ANNOTATIONS.revisionId];
	if (deployment?.metadata?.labels?.[CANARY_LABEL] !== "true" || !revisionId) {
		return undefined;
	}
	return { deployment, revisionId };
}

async function requireHeld(ctx: Ctx, ref: WorkloadRef): Promise<Held> {
	const held = await findHeld(ctx, ref);
	if (!held) {
		throw new AppError(
			"CONFLICT",
			`Workload ${ref.name} has no canary held for a stepped rollout.`,
		);
	}
	return held;
}

/** Splits the weighted TraefikServices of the workload; `percent` 100 sends everything to the canary. */
async function splitTraffic(
	ctx: Ctx,
	ref: WorkloadRef,
	revisionId: string,
	percent: number,
): Promise<void> {
	const namespace = scopeName(ref);
	const services = await ctx.api.list("TraefikService", {
		namespace,
		labelSelector: workloadSelector(ref),
	});
	if (services.length === 0) {
		throw new AppError("CONFLICT", `The weighted routing of ${ref.name} is missing.`);
	}
	for (const s of services) {
		const weighted = s.spec.weighted as { services?: { port?: number }[] } | undefined;
		const port = weighted?.services?.[0]?.port;
		const name = s.metadata.name;
		if (port === undefined || name === undefined) continue;
		await ctx.api.jsonPatch("TraefikService", name, namespace, [
			{
				op: "replace",
				path: "/spec/weighted/services",
				value: weightedLegs(
					objectNames.primary(ref),
					objectNames.canaryService(ref, revisionId),
					port,
					percent,
				),
			},
		]);
	}
}

export async function setCanaryWeight(
	ctx: Ctx,
	ref: WorkloadRef,
	percent: number,
): Promise<WorkloadStatus> {
	const held = await requireHeld(ctx, ref);
	await splitTraffic(ctx, ref, held.revisionId, percent);
	return workloadStatus(ctx, ref);
}

const escapePointer = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");

/**
 * JSON patch that turns the stable Deployment into the canary's revision: the canary's pod template (labelled for the
 * stable Deployment instead), its replica count and its revision annotations. Exported for tests.
 */
export function promotionPatch(canary: V1Deployment, stableName: string) {
	const template = structuredClone(canary.spec?.template ?? {});
	const labels: Record<string, string> = {
		...template.metadata?.labels,
		[DEPLOYMENT_LABEL]: stableName,
	};
	delete labels[CANARY_LABEL];
	template.metadata = { ...template.metadata, labels };
	const annotations = canary.metadata?.annotations ?? {};
	const replicas = Number(annotations[ANNOTATIONS.desiredReplicas] ?? canary.spec?.replicas ?? 1);
	const ops: { op: "add" | "replace"; path: string; value: unknown }[] = [
		{ op: "replace", path: "/spec/template", value: template },
		{ op: "replace", path: "/spec/replicas", value: replicas },
	];
	const revisionLabel = labels[LABELS.revision];
	if (revisionLabel !== undefined) {
		ops.push({
			op: "add",
			path: `/metadata/labels/${escapePointer(LABELS.revision)}`,
			value: revisionLabel,
		});
	}
	for (const key of [
		ANNOTATIONS.revisionId,
		ANNOTATIONS.podSecurityEnforce,
		ANNOTATIONS.desiredReplicas,
		ANNOTATIONS.strategy,
	]) {
		const value = annotations[key];
		if (value !== undefined) {
			ops.push({ op: "add", path: `/metadata/annotations/${escapePointer(key)}`, value });
		}
	}
	return ops;
}

/**
 * Sends everything to the canary, rolls the stable Deployment over to the canary's revision, moves traffic back to
 * the stable Service and removes the canary. A failed rollout leaves the canary serving all traffic.
 */
export async function promoteCanary(
	ctx: Ctx,
	ref: WorkloadRef,
	hooks: ApplyHooks,
): Promise<WorkloadStatus> {
	const held = await requireHeld(ctx, ref);
	const namespace = scopeName(ref);
	const stable = objectNames.primary(ref);
	if (!(await ctx.api.get("Deployment", stable, namespace))) {
		throw new AppError("CONFLICT", `The stable Deployment of ${ref.name} does not exist.`);
	}
	await splitTraffic(ctx, ref, held.revisionId, 100);
	hooks.onProgress(
		"All traffic goes to the canary. Rolling the stable Deployment over to the new revision.",
	);
	await ctx.api.jsonPatch("Deployment", stable, namespace, promotionPatch(held.deployment, stable));
	const result = await waitForRollout(ctx, {
		namespace,
		deployment: stable,
		ref,
		timeoutMs: ctx.cfg.rolloutTimeoutSec * 1000,
		signal: hooks.signal,
		onProgress: hooks.onProgress,
		revisionId: held.revisionId,
	});
	if (!result.ok) {
		throw new Error(
			`The stable Deployment did not reach the new revision: ${result.reason}. The canary keeps serving all traffic.`,
		);
	}
	await removeCanaryRouting(ctx, ref);
	hooks.onProgress("Traffic is back on the stable Service. Removing the canary.");
	await removeCanaryObjects(ctx, ref);
	await pruneUnreferencedConfig(ctx, ref);
	log.info({ workload: ref.name, revision: held.revisionId }, "canary promoted");
	return workloadStatus(ctx, ref);
}

/** Back to the stable revision: the canary's routes and objects go. Safe to repeat. */
export async function abortCanary(ctx: Ctx, ref: WorkloadRef): Promise<WorkloadStatus> {
	await removeCanaryRouting(ctx, ref);
	await removeCanaryObjects(ctx, ref);
	await pruneUnreferencedConfig(ctx, ref);
	log.info({ workload: ref.name }, "canary aborted");
	return workloadStatus(ctx, ref);
}
