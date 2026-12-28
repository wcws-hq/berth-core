import type { DbOrTx as Database } from "@wcws/db";
import { effectiveMaxReplicas, isScalable, type ServiceSpec } from "@wcws/shared";
import { publishPlatformEvent } from "../../events";
import { replicasForDeploy } from "./decide";
import { getState, recordDecision, removeState, saveState } from "./store";

/**
 * The replica count a deployment of `spec` starts with. A fixed service starts with `spec.replicas`; an autoscaled
 * one keeps the count the autoscaler had reached (see `replicasForDeploy`), so a deploy does not drop its capacity.
 */
export async function replicasForNextDeploy(
	db: Database,
	serviceId: string,
	spec: ServiceSpec,
	policyMaxReplicas: number | null,
): Promise<number> {
	if (spec.scaling?.mode !== "auto") return spec.replicas;
	const state = await getState(db, serviceId);
	return replicasForDeploy({
		specReplicas: spec.replicas,
		scaling: spec.scaling,
		maxReplicas: effectiveMaxReplicas(spec.scaling, policyMaxReplicas ?? undefined),
		state,
	});
}

/**
 * A deployment finished and its revision serves with `applied` replicas: the service is awake whatever it was, the
 * cooldowns start over, and a service that was asleep is reported as woken. A spec without scaling drops the state.
 */
export async function resetAfterDeploy(
	db: Database,
	args: {
		serviceId: string;
		organizationId: string;
		spec: ServiceSpec;
		applied: number;
		now?: Date;
	},
): Promise<void> {
	const now = args.now ?? new Date();
	const key = { serviceId: args.serviceId, organizationId: args.organizationId };
	if (!isScalable(args.spec.scaling)) {
		await removeState(db, args.serviceId);
		return;
	}
	const previous = await getState(db, args.serviceId);
	await saveState(
		db,
		key,
		{
			state: "awake",
			currentReplicas: args.applied,
			specReplicas: args.spec.replicas,
			lastScaleUpAt: null,
			lastScaleDownAt: null,
			asleepSince: null,
			retryAfter: null,
			holdUntil: null,
			lastError: null,
		},
		now,
	);
	const reason = `A deployment finished: ${args.applied} replica(s) run and the cooldowns start over.`;
	await recordDecision(
		db,
		{
			...key,
			trigger: "deploy",
			action: "reset",
			fromReplicas: previous?.currentReplicas ?? args.applied,
			toReplicas: args.applied,
			reason,
			signals: null,
		},
		now,
	);
	if (previous?.state === "asleep") {
		publishPlatformEvent({
			kind: "autoscale.woke",
			organizationId: args.organizationId,
			serviceId: args.serviceId,
			replicas: args.applied,
			trigger: "deploy",
			detail: "A deployment started the service again.",
			at: now.toISOString(),
		});
	}
}
