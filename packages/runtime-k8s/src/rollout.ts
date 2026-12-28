import { setTimeout as sleep } from "node:timers/promises";
import type { V1Deployment, V1Pod, V1ReplicaSet } from "@kubernetes/client-node";
import { getLogger, scrubString } from "@wcws/logger";
import { LABELS } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";
import type { Ctx, Progress } from "./context";
import { ANNOTATIONS, APP_CONTAINER, DEPLOYMENT_LABEL, labelSafe, workloadSelector } from "./names";
import { readLogText } from "./podlogs";
import { describeProblems, type PodProblem, podName, podProblems } from "./pods";

const log = getLogger("runtime-k8s");

/** Image pull errors are retried by the kubelet; only a persistent one fails the rollout early. */
const PULL_FAILURE_GRACE_MS = 15_000;
/** Quota or admission rejections surface as ReplicaFailure; a short grace avoids reacting to flaps. */
const REPLICA_FAILURE_GRACE_MS = 5_000;

export type RolloutResult = { ok: true } | { ok: false; reason: string; cancelled: boolean };

type WaitOptions = {
	namespace: string;
	deployment: string;
	ref: WorkloadRef;
	timeoutMs: number;
	signal?: AbortSignal;
	onProgress: Progress;
	/** Only pods of this revision are inspected for failures (old pods may be unhealthy for unrelated reasons). */
	revisionId?: string;
};

export function podSelectorFor(ref: WorkloadRef, deployment: string): string {
	return `${workloadSelector(ref)},${DEPLOYMENT_LABEL}=${deployment}`;
}

function isRolloutComplete(d: V1Deployment): boolean {
	const want = d.spec?.replicas ?? 1;
	const s = d.status;
	return (
		(s?.observedGeneration ?? 0) >= (d.metadata?.generation ?? 0) &&
		(s?.updatedReplicas ?? 0) === want &&
		(s?.replicas ?? 0) === want &&
		(s?.availableReplicas ?? 0) === want
	);
}

function conditionOf(d: V1Deployment, type: string) {
	return (d.status?.conditions ?? []).find((c) => c.type === type);
}

async function crashLogTail(
	ctx: Ctx,
	ns: string,
	pods: V1Pod[],
	problems: PodProblem[],
): Promise<string> {
	const crashed = problems.find((p) => p.reason === "CrashLoopBackOff" || p.reason === "Error");
	if (!crashed) return "";
	const pod = pods.find((p) => podName(p) === crashed.pod);
	if (!pod) return "";
	const text = await readLogText(ctx, ns, crashed.pod, APP_CONTAINER, {
		tailLines: 15,
		previous: true,
	});
	const trimmed = scrubString(text.trim());
	return trimmed ? `. Last output: ${trimmed.slice(-600)}` : "";
}

/**
 * Waits until the Deployment's rollout is complete. Fails early on conditions that cannot heal
 * (bad image reference, crash loop, admission or quota rejection) instead of waiting for the deadline.
 */
export async function waitForRollout(ctx: Ctx, opts: WaitOptions): Promise<RolloutResult> {
	const { api } = ctx;
	const started = Date.now();
	const firstSeen = new Map<string, number>();
	let replicaFailureSince: number | undefined;
	let lastProgress = "";

	for (;;) {
		if (opts.signal?.aborted)
			return { ok: false, reason: "deployment was cancelled", cancelled: true };
		const d = await api.get("Deployment", opts.deployment, opts.namespace);
		if (!d)
			return { ok: false, reason: `deployment ${opts.deployment} disappeared`, cancelled: false };

		if (isRolloutComplete(d)) {
			// Status can run ahead of the ReplicaSet scale-down: an old pod may not be marked for deletion yet.
			const live = (
				await api.list("Pod", {
					namespace: opts.namespace,
					labelSelector: podSelectorFor(opts.ref, opts.deployment),
				})
			).filter((p) => !p.metadata?.deletionTimestamp);
			if (live.length <= (d.spec?.replicas ?? 1)) return { ok: true };
			await sleep(ctx.cfg.pollMs);
			continue;
		}
		// Status still describes the previous generation; its conditions say nothing about this rollout.
		if ((d.status?.observedGeneration ?? 0) < (d.metadata?.generation ?? 0)) {
			await sleep(ctx.cfg.pollMs);
			continue;
		}

		const ready = d.status?.readyReplicas ?? 0;
		const want = d.spec?.replicas ?? 1;
		const progress = `${ready}/${want} replicas ready`;
		if (progress !== lastProgress) {
			lastProgress = progress;
			opts.onProgress(`${opts.deployment}: ${progress}`);
		}

		const allPods = await api.list("Pod", {
			namespace: opts.namespace,
			labelSelector: podSelectorFor(opts.ref, opts.deployment),
		});
		const pods = opts.revisionId
			? allPods.filter(
					(p) => p.metadata?.labels?.[LABELS.revision] === labelSafe(opts.revisionId ?? ""),
				)
			: allPods;
		const problems = podProblems(pods);

		const now = Date.now();
		for (const p of problems) {
			if (!p.fatal && !p.pull) continue;
			const key = `${p.pod}|${p.reason}`;
			const since = firstSeen.get(key) ?? now;
			firstSeen.set(key, since);
			if (p.fatal || now - since >= PULL_FAILURE_GRACE_MS) {
				const tail = await crashLogTail(ctx, opts.namespace, pods, problems);
				return { ok: false, reason: `${describeProblems(problems)}${tail}`, cancelled: false };
			}
		}

		const failure = conditionOf(d, "ReplicaFailure");
		if (failure?.status === "True") {
			replicaFailureSince ??= now;
			if (now - replicaFailureSince >= REPLICA_FAILURE_GRACE_MS) {
				return {
					ok: false,
					reason: `${failure.reason ?? "ReplicaFailure"}: ${failure.message ?? "pods could not be created"}`,
					cancelled: false,
				};
			}
		} else {
			replicaFailureSince = undefined;
		}

		const deadline = conditionOf(d, "Progressing");
		if (deadline?.reason === "ProgressDeadlineExceeded") {
			const detail = problems.length > 0 ? describeProblems(problems) : progress;
			return { ok: false, reason: `progress deadline exceeded (${detail})`, cancelled: false };
		}

		if (now - started >= opts.timeoutMs) {
			const detail = problems.length > 0 ? describeProblems(problems) : progress;
			return {
				ok: false,
				reason: `timed out after ${Math.round(opts.timeoutMs / 1000)}s waiting for rollout (${detail})`,
				cancelled: false,
			};
		}
		await sleep(ctx.cfg.pollMs);
	}
}

function revisionNumber(o: { metadata?: { annotations?: Record<string, string> } }): number {
	return Number(o.metadata?.annotations?.["deployment.kubernetes.io/revision"] ?? "0");
}

function ownedBy(rs: V1ReplicaSet, d: V1Deployment): boolean {
	return (rs.metadata?.ownerReferences ?? []).some((o) => o.uid === d.metadata?.uid);
}

/** Pod template of the newest ReplicaSet older than the Deployment's current revision, if any. */
export async function previousRevision(
	ctx: Ctx,
	namespace: string,
	d: V1Deployment,
): Promise<V1ReplicaSet | undefined> {
	const selector = Object.entries(d.spec?.selector?.matchLabels ?? {})
		.map(([k, v]) => `${k}=${v}`)
		.join(",");
	const sets = await ctx.api.list("ReplicaSet", { namespace, labelSelector: selector });
	const current = revisionNumber(d);
	return sets
		.filter((rs) => ownedBy(rs, d) && revisionNumber(rs) < current)
		.sort((a, b) => revisionNumber(b) - revisionNumber(a))[0];
}

/**
 * Same as `kubectl rollout undo`: replaces the Deployment's pod template with the previous
 * ReplicaSet's template and waits for it to become available again.
 */
export async function rollbackTo(
	ctx: Ctx,
	namespace: string,
	d: V1Deployment,
	previous: V1ReplicaSet,
	ref: WorkloadRef,
	onProgress: Progress,
): Promise<RolloutResult> {
	const name = d.metadata?.name ?? "";
	const template = structuredClone(previous.spec?.template ?? {});
	if (template.metadata?.labels) delete template.metadata.labels["pod-template-hash"];
	const ops: { op: "add" | "replace"; path: string; value: unknown }[] = [
		{ op: "replace", path: "/spec/template", value: template },
	];
	const previousRevisionId = previous.metadata?.annotations?.[ANNOTATIONS.revisionId];
	if (previousRevisionId) {
		ops.push({
			op: "add",
			path: `/metadata/annotations/${ANNOTATIONS.revisionId.replace("/", "~1")}`,
			value: previousRevisionId,
		});
	}
	await ctx.api.jsonPatch("Deployment", name, namespace, ops);
	log.info({ deployment: name, namespace }, "rolled deployment back to previous ReplicaSet");
	onProgress(`${name}: rolled back to the previous revision, waiting for it to become available`);
	return waitForRollout(ctx, {
		namespace,
		deployment: name,
		ref,
		timeoutMs: ctx.cfg.rolloutTimeoutSec * 1000,
		onProgress,
	});
}
