import {
	type AutoscaleSignals,
	type AutoscaleTrigger,
	autoscaleState,
	type DbOrTx as Database,
} from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import { AppError, type WorkloadRef, type WorkloadStatus } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { publishPlatformEvent } from "../../events";
import type { GatewayHub } from "../gateway/hub";
import { recordDecision, type StateRow, saveState } from "./store";

const log = getLogger("autoscale");

/** What the control loop and the manual overrides need from the process. Tests replace the clock and the hub. */
export type AutoscaleRuntime = {
	db: Database;
	hub: () => GatewayHub | null;
	now: () => Date;
};

/** A scaling or wake can take a health gate and a pull: as long as the node allows a deployment step. */
export const SCALE_TIMEOUT_MS = 5 * 60_000;
/** After a failed scale the loop leaves the service alone this long. */
const RETRY_AFTER_FAILURE_MS = 60_000;

export type ServiceTarget = {
	serviceId: string;
	organizationId: string;
	nodeId: string;
	ref: WorkloadRef;
};

export type ScaleMeta = {
	trigger: AutoscaleTrigger;
	action: "scale_up" | "scale_down" | "sleep" | "wake";
	reason: string;
	signals: AutoscaleSignals | null;
	/** A manual change pauses the loop for this long. */
	holdMs?: number;
};

function eventFor(
	target: ServiceTarget,
	from: number,
	to: number,
	meta: ScaleMeta,
	at: string,
): Parameters<typeof publishPlatformEvent>[0] {
	const base = { organizationId: target.organizationId, serviceId: target.serviceId, at };
	if (meta.action === "sleep") {
		return {
			...base,
			kind: "autoscale.slept",
			trigger: meta.trigger === "manual" ? "manual" : "auto",
			detail: meta.reason,
		};
	}
	if (meta.action === "wake") {
		return {
			...base,
			kind: "autoscale.woke",
			replicas: to,
			trigger: meta.trigger === "deploy" || meta.trigger === "manual" ? meta.trigger : "waker",
			detail: meta.reason,
		};
	}
	return {
		...base,
		kind: "autoscale.scaled",
		fromReplicas: from,
		toReplicas: to,
		trigger: meta.trigger === "manual" ? "manual" : "auto",
		detail: meta.reason,
	};
}

/**
 * Ask the node to run `to` replicas through `workload.scale` (the same path for the loop, a person and the waker's
 * wake), then record what happened: the state row, the decision and the event. A failure is recorded too and the
 * service is left alone for a minute; the error is thrown so a manual caller can show it.
 */
export async function executeScale(
	rt: AutoscaleRuntime,
	target: ServiceTarget,
	from: number,
	to: number,
	meta: ScaleMeta,
): Promise<void> {
	const hub = rt.hub();
	const key = { serviceId: target.serviceId, organizationId: target.organizationId };
	try {
		if (!hub) throw new AppError("INTERNAL", "The agent gateway is not running.");
		await hub.call(
			target.nodeId,
			{ kind: "workload.scale", ref: target.ref, replicas: to },
			{ timeoutMs: SCALE_TIMEOUT_MS },
		);
	} catch (err) {
		const message = scrubString(err instanceof Error ? err.message : String(err)).slice(0, 500);
		log.warn({ serviceId: target.serviceId, from, to, err: message }, "scaling failed");
		const failedAt = rt.now();
		await saveState(
			rt.db,
			key,
			{
				retryAfter: new Date(failedAt.getTime() + RETRY_AFTER_FAILURE_MS),
				lastError: message,
			},
			failedAt,
		);
		await recordDecision(
			rt.db,
			{
				...key,
				trigger: meta.trigger,
				action: "failed",
				fromReplicas: from,
				toReplicas: to,
				reason: `Could not scale to ${to}: ${message}`,
				signals: meta.signals,
			},
			failedAt,
		);
		throw err;
	}
	const doneAt = rt.now();
	const sleeping = meta.action === "sleep";
	await saveState(
		rt.db,
		key,
		{
			state: sleeping ? "asleep" : "awake",
			currentReplicas: to,
			asleepSince: sleeping ? doneAt : null,
			...(meta.action === "scale_down" || sleeping
				? { lastScaleDownAt: doneAt }
				: { lastScaleUpAt: doneAt }),
			retryAfter: null,
			lastError: null,
			holdUntil: meta.holdMs === undefined ? null : new Date(doneAt.getTime() + meta.holdMs),
		},
		doneAt,
	);
	await recordDecision(
		rt.db,
		{
			...key,
			trigger: meta.trigger,
			action: meta.action,
			fromReplicas: from,
			toReplicas: to,
			reason: meta.reason,
			signals: meta.signals,
		},
		doneAt,
	);
	publishPlatformEvent(eventFor(target, from, to, meta, doneAt.toISOString()));
}

/**
 * The node reports a service that the control plane has down as asleep as awake again: its waker (or a restart)
 * woke it. Only the first caller to flip the row records the wake, so every API instance can call this.
 */
export async function markWoken(
	rt: AutoscaleRuntime,
	target: Pick<ServiceTarget, "serviceId" | "organizationId">,
	status: Pick<WorkloadStatus, "desiredReplicas">,
	trigger: AutoscaleTrigger = "waker",
): Promise<boolean> {
	const now = rt.now();
	const flipped = await rt.db
		.update(autoscaleState)
		.set({
			state: "awake",
			currentReplicas: status.desiredReplicas,
			asleepSince: null,
			lastScaleUpAt: now,
			retryAfter: null,
			lastError: null,
			updatedAt: now,
		})
		.where(
			and(
				eq(autoscaleState.serviceId, target.serviceId),
				eq(autoscaleState.organizationId, target.organizationId),
				eq(autoscaleState.state, "asleep"),
			),
		)
		.returning({ from: autoscaleState.currentReplicas });
	if (flipped.length === 0) return false;
	const reason =
		trigger === "waker"
			? "A request arrived and the node woke the service."
			: "The service was started again.";
	await recordDecision(
		rt.db,
		{
			organizationId: target.organizationId,
			serviceId: target.serviceId,
			trigger,
			action: "wake",
			fromReplicas: 0,
			toReplicas: status.desiredReplicas,
			reason,
			signals: null,
		},
		now,
	);
	publishPlatformEvent({
		kind: "autoscale.woke",
		organizationId: target.organizationId,
		serviceId: target.serviceId,
		replicas: status.desiredReplicas,
		trigger: trigger === "manual" || trigger === "deploy" ? trigger : "waker",
		detail: reason,
		at: now.toISOString(),
	});
	return true;
}

/** The loop's own memory of a service the node says sleeps although the row says awake (lost state, restored database). */
export async function markSleeping(rt: AutoscaleRuntime, row: StateRow): Promise<void> {
	const now = rt.now();
	await saveState(
		rt.db,
		{ serviceId: row.serviceId, organizationId: row.organizationId },
		{ state: "asleep", currentReplicas: 0, asleepSince: now },
		now,
	);
}
