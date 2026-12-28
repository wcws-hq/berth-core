import { setTimeout as sleep } from "node:timers/promises";
import type { V1Deployment } from "@kubernetes/client-node";
import { getLogger } from "@wcws/logger";
import { type ApplyHooks, scopeName } from "@wcws/runtime";
import {
	AppError,
	type DesiredWorkload,
	evaluateDesiredWorkload,
	hasErrors,
	kubernetesUnsupportedViolations,
	type WorkloadRef,
	type WorkloadStatus,
} from "@wcws/shared";
import type { Ctx } from "./context";
import {
	applyService,
	assertNotForeign,
	ensureRouting,
	ensureScope,
	ensureSupport,
	hasTraefikCrds,
	pruneSuperseded,
	removeCanaryObjects,
	removeCanaryServices,
	type Support,
} from "./ensure";
import { buildConfigObjects } from "./manifests/config";
import { refOf } from "./manifests/ref";
import {
	buildBasicAuthSecret,
	buildIngresses,
	buildRedirectIngresses,
	buildTlsSecrets,
	buildWeightedRouting,
	publicDomains,
	routingMiddlewares,
} from "./manifests/routing";
import {
	buildCanaryService,
	buildDeployment,
	buildPublishedPolicy,
	buildPublishedService,
	hasVolumes,
} from "./manifests/workload";
import { ANNOTATIONS, CANARY_LABEL, objectNames } from "./names";
import { isPodReady, podProblems } from "./pods";
import {
	podSelectorFor,
	previousRevision,
	type RolloutResult,
	rollbackTo,
	waitForRollout,
} from "./rollout";
import { activeDeployment, listWorkloadDeployments, workloadStatus } from "./status";

const log = getLogger("runtime-k8s");

const POD_TERMINATION_WAIT_MS = 90_000;

export type PlanKind = "recreate" | "rolling" | "bluegreen" | "canary";
export type Plan = { kind: PlanKind; note?: string };

/**
 * Chooses the strategy actually executed. Workloads with volumes never run two instances at once,
 * and a canary needs a stable version, domains to split traffic on, and replicas to run.
 */
export function planStrategy(desired: DesiredWorkload, existing: V1Deployment[]): Plan {
	const wanted = desired.spec.strategy.type;
	if (hasVolumes(desired.spec)) {
		return {
			kind: "recreate",
			note:
				wanted === "recreate"
					? undefined
					: `${wanted} would run two instances against the same volume; replacing the running instance instead`,
		};
	}
	if (wanted !== "canary") return { kind: wanted };
	const ref = refOf(desired);
	const primary = existing.find((d) => d.metadata?.name === objectNames.primary(ref));
	if (!primary || (primary.spec?.replicas ?? 0) === 0 || desired.spec.replicas === 0) {
		return {
			kind: "rolling",
			note: "no running stable version to compare against; deploying with a rolling update",
		};
	}
	if (publicDomains(desired).length === 0) {
		return {
			kind: "rolling",
			note: "canary splits traffic at the ingress and this workload has no public domain; deploying with a rolling update",
		};
	}
	return { kind: "canary" };
}

function throwIfAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new Error("deployment was cancelled");
}

function timeoutMs(ctx: Ctx): number {
	return ctx.cfg.rolloutTimeoutSec * 1000;
}

type Run = {
	ctx: Ctx;
	desired: DesiredWorkload;
	hooks: ApplyHooks;
	support: Support;
	existing: V1Deployment[];
};

function deploymentFor(
	run: Run,
	name: string,
	replicas: number,
	strategy: "RollingUpdate" | "Recreate",
	extraLabels?: Record<string, string>,
) {
	return buildDeployment(run.desired, {
		name,
		replicas,
		strategy,
		hasEnvSecret: run.support.hasEnvSecret,
		hasPullSecret: run.support.hasPullSecret,
		progressDeadlineSeconds: run.ctx.cfg.rolloutTimeoutSec,
		extraLabels,
	});
}

async function applyAndWait(run: Run, d: V1Deployment): Promise<RolloutResult> {
	const { ctx, desired, hooks } = run;
	const ns = scopeName(refOf(desired));
	const name = d.metadata?.name ?? "";
	await ctx.api.apply("Deployment", d);
	hooks.onProgress(`${name}: applied revision ${desired.revisionId}, waiting for rollout`);
	return waitForRollout(ctx, {
		namespace: ns,
		deployment: name,
		ref: refOf(desired),
		timeoutMs: timeoutMs(ctx),
		signal: hooks.signal,
		onProgress: hooks.onProgress,
		revisionId: desired.revisionId,
	});
}

function failureMessage(
	desired: DesiredWorkload,
	result: Extract<RolloutResult, { ok: false }>,
): string {
	return result.cancelled
		? `Deployment of revision ${desired.revisionId} was cancelled`
		: `Rollout of revision ${desired.revisionId} failed: ${result.reason}`;
}

/** Restores the previous ReplicaSet (or removes a first-ever attempt) and throws an explanatory Error. */
async function failSingle(
	run: Run,
	name: string,
	hadPrevious: boolean,
	result: Extract<RolloutResult, { ok: false }>,
): Promise<never> {
	const { ctx, desired, hooks } = run;
	const ref = refOf(desired);
	const ns = scopeName(ref);
	const head = failureMessage(desired, result);
	if (!desired.spec.strategy.autoRollback) {
		throw new Error(
			`${head}. autoRollback is disabled, so the failed rollout was left in place for inspection.`,
		);
	}
	if (!hadPrevious) {
		await ctx.api.delete("Deployment", name, ns);
		throw new Error(
			`${head}. There is no earlier revision to restore, so the failed deployment was removed.`,
		);
	}
	const current = await ctx.api.get("Deployment", name, ns);
	const previous = current ? await previousRevision(ctx, ns, current) : undefined;
	if (!current || !previous) {
		throw new Error(`${head}. No earlier ReplicaSet exists to roll back to.`);
	}
	const prevId = previous.metadata?.annotations?.[ANNOTATIONS.revisionId] ?? "previous";
	const rolled = await rollbackTo(ctx, ns, current, previous, ref, hooks.onProgress);
	if (!rolled.ok) {
		throw new Error(
			`${head}. Rolling back to revision ${prevId} also failed: ${rolled.ok ? "" : rolled.reason}`,
		);
	}
	throw new Error(`${head}. Rolled back to revision ${prevId}, which is serving traffic again.`);
}

/** Deletes Deployments; with `waitForPods`, returns only once their pods are gone (volumes must be released). */
async function deleteDeployments(
	ctx: Ctx,
	ref: WorkloadRef,
	names: string[],
	opts: { waitForPods: boolean } = { waitForPods: false },
): Promise<void> {
	const ns = scopeName(ref);
	for (const name of names) await ctx.api.delete("Deployment", name, ns);
	if (!opts.waitForPods) return;
	const deadline = Date.now() + POD_TERMINATION_WAIT_MS;
	for (const name of names) {
		for (;;) {
			const pods = await ctx.api.list("Pod", {
				namespace: ns,
				labelSelector: podSelectorFor(ref, name),
			});
			if (pods.length === 0) break;
			if (Date.now() > deadline)
				throw new Error(`timed out waiting for the pods of ${name} to terminate`);
			await sleep(ctx.cfg.pollMs);
		}
	}
}

/** recreate and rolling: one Deployment named after the workload. */
async function deploySingle(run: Run, strategy: "RollingUpdate" | "Recreate"): Promise<void> {
	const { ctx, desired } = run;
	const ref = refOf(desired);
	const primary = objectNames.primary(ref);
	const prev = run.existing.find((d) => d.metadata?.name === primary);
	const others = run.existing.filter(
		(d) => d.metadata?.name !== primary && d.metadata?.name !== objectNames.canary(ref),
	);

	const volumes = hasVolumes(desired.spec);
	const otherNames = others.map((d) => d.metadata?.name ?? "");
	if (!prev && others.length > 0 && !volumes) {
		await deploySwap(run, primary, strategy);
		return;
	}
	// Volumes: nothing else may keep the volume mounted while the new instance starts.
	if (volumes && others.length > 0) {
		await deleteDeployments(ctx, ref, otherNames, { waitForPods: true });
	}

	await applyService(ctx, desired, primary);
	const result = await applyAndWait(
		run,
		deploymentFor(run, primary, desired.spec.replicas, strategy),
	);
	if (!result.ok) await failSingle(run, primary, prev !== undefined, result);
	// Leftovers of an earlier blue/green layout, now that the primary serves.
	if (!volumes && others.length > 0) await deleteDeployments(ctx, ref, otherNames);
}

/**
 * Starts `target` next to the running Deployment, waits for it, moves the Service over, then removes
 * everything else. Used for blue/green and for converting between layouts.
 */
async function deploySwap(
	run: Run,
	target: string,
	strategy: "RollingUpdate" | "Recreate",
): Promise<void> {
	const { ctx, desired, hooks } = run;
	const ref = refOf(desired);
	const ns = scopeName(ref);
	const current = await activeDeployment(ctx, ref, run.existing);
	const others = run.existing
		.map((d) => d.metadata?.name ?? "")
		.filter((n) => n !== target && n !== objectNames.canary(ref));

	if (!current) await applyService(ctx, desired, target);
	const result = await applyAndWait(
		run,
		deploymentFor(run, target, desired.spec.replicas, strategy),
	);
	if (!result.ok) {
		const existedBefore = run.existing.some((d) => d.metadata?.name === target);
		if (desired.spec.strategy.autoRollback || !existedBefore) {
			await ctx.api.delete("Deployment", target, ns);
		}
		const kept = current
			? `The previous revision (${current.metadata?.name}) was never touched and keeps serving traffic.`
			: "Nothing was serving before this attempt.";
		throw new Error(`${failureMessage(desired, result)}. ${kept}`);
	}
	throwIfAborted(hooks.signal);
	await applyService(ctx, desired, target);
	hooks.onProgress(`traffic switched to ${target}`);
	if (others.length > 0) {
		await deleteDeployments(ctx, ref, others);
		hooks.onProgress(`drained and removed ${others.join(", ")}`);
	}
}

async function deployBlueGreen(run: Run): Promise<void> {
	const ref = refOf(run.desired);
	const current = await activeDeployment(run.ctx, ref, run.existing);
	const blue = objectNames.blue(ref);
	const target = current?.metadata?.name === blue ? objectNames.green(ref) : blue;
	await deploySwap(run, target, "RollingUpdate");
}

function canaryReplicas(replicas: number, percent: number): number {
	return Math.min(replicas, Math.max(1, Math.ceil((replicas * percent) / 100)));
}

async function removeCanary(ctx: Ctx, desired: DesiredWorkload): Promise<void> {
	await removeCanaryObjects(ctx, refOf(desired));
}

/** Watches the live canary for `gateSec`; any restart, unready pod or pod fault fails the gate. */
async function canaryGate(run: Run): Promise<RolloutResult> {
	const { ctx, desired, hooks } = run;
	const ref = refOf(desired);
	const ns = scopeName(ref);
	const name = objectNames.canary(ref);
	const end = Date.now() + desired.spec.strategy.healthGateSec * 1000;
	let lastLeft = -1;
	while (Date.now() < end) {
		if (hooks.signal.aborted)
			return { ok: false, reason: "deployment was cancelled", cancelled: true };
		const pods = await ctx.api.list("Pod", {
			namespace: ns,
			labelSelector: podSelectorFor(ref, name),
		});
		const problems = podProblems(pods);
		if (problems.some((p) => p.fatal || p.pull)) {
			return {
				ok: false,
				reason: `canary pod unhealthy: ${problems.map((p) => p.message).join("; ")}`,
				cancelled: false,
			};
		}
		const restarts = pods
			.flatMap((p) => p.status?.containerStatuses ?? [])
			.some((s) => s.restartCount > 0);
		if (restarts)
			return {
				ok: false,
				reason: "canary container restarted during the health gate",
				cancelled: false,
			};
		if (pods.length === 0 || !pods.every(isPodReady)) {
			return {
				ok: false,
				reason: "canary pod stopped being ready during the health gate",
				cancelled: false,
			};
		}
		const left = Math.ceil((end - Date.now()) / 1000);
		if (left !== lastLeft && left % 10 === 0) {
			lastLeft = left;
			hooks.onProgress(`canary healthy, ${left}s left in the health gate`);
		}
		await sleep(Math.min(ctx.cfg.pollMs, Math.max(0, end - Date.now())));
	}
	return { ok: true };
}

/**
 * Stepped canary (`strategy.slo`): the canary Deployment starts next to the stable one, passes its rollout gate and
 * gets weighted routing at 0%. Nothing here promotes it; `canary.ts` moves the weight and ends the rollout.
 * The canary is sized for the largest step, not for the whole workload: promoting rolls the stable Deployment.
 */
async function holdCanary(run: Run): Promise<void> {
	const { ctx, desired, hooks } = run;
	const ref = refOf(desired);
	const slo = desired.spec.strategy.slo;
	if (!slo) throw new Error("holdCanary needs a traffic policy");
	if (!(await hasTraefikCrds(ctx))) {
		throw new Error(
			"canary releases need the Traefik CRDs (traefik.io/v1alpha1), which are not installed in this cluster",
		);
	}
	await applyService(ctx, desired, objectNames.primary(ref));
	const canaryService = buildCanaryService(desired);
	if (canaryService) {
		await removeCanaryServices(ctx, ref, canaryService.metadata?.name);
		await ctx.api.apply("Service", canaryService);
	}
	const replicas = canaryReplicas(desired.spec.replicas, Math.max(...slo.steps));
	const started = await applyAndWait(
		run,
		deploymentFor(run, objectNames.canary(ref), replicas, "RollingUpdate", {
			[CANARY_LABEL]: "true",
		}),
	);
	if (!started.ok) {
		await removeCanary(ctx, desired);
		throw new Error(`${failureMessage(desired, started)}. The stable revision was not touched.`);
	}
	try {
		await ensureRouting(ctx, desired, { kind: "canary", percent: 0, syncIngresses: true });
	} catch (err) {
		await removeCanary(ctx, desired);
		throw err;
	}
	hooks.onProgress(`canary ${desired.revisionId} is healthy and receives no traffic yet`);
}

async function deployCanary(run: Run): Promise<void> {
	const { ctx, desired, hooks } = run;
	const ref = refOf(desired);
	const percent = desired.spec.strategy.canaryPercent;
	const stable = objectNames.primary(ref);

	if (!(await hasTraefikCrds(ctx))) {
		throw new Error(
			"canary releases need the Traefik CRDs (traefik.io/v1alpha1), which are not installed in this cluster",
		);
	}
	await applyService(ctx, desired, stable);
	const canaryService = buildCanaryService(desired);
	if (canaryService) await ctx.api.apply("Service", canaryService);

	const canary = deploymentFor(
		run,
		objectNames.canary(ref),
		canaryReplicas(desired.spec.replicas, percent),
		"RollingUpdate",
		{ [CANARY_LABEL]: "true" },
	);
	const started = await applyAndWait(run, canary);
	if (!started.ok) {
		await removeCanary(ctx, desired);
		throw new Error(`${failureMessage(desired, started)}. The stable revision was not touched.`);
	}

	const restoreRouting = async () => {
		await ensureRouting(ctx, desired, { kind: "plain" });
		await removeCanary(ctx, desired);
	};

	await ensureRouting(ctx, desired, { kind: "canary", percent });
	hooks.onProgress(
		`canary ${desired.revisionId} receives ${percent}% of traffic for ${desired.spec.strategy.healthGateSec}s`,
	);
	const gate = await canaryGate(run);
	if (!gate.ok) {
		await restoreRouting();
		throw new Error(`${failureMessage(desired, gate)}. Traffic is back on the stable revision.`);
	}

	hooks.onProgress("canary passed its health gate, promoting");
	const promoted = await applyAndWait(
		run,
		deploymentFor(run, stable, desired.spec.replicas, "RollingUpdate"),
	);
	if (!promoted.ok) {
		await restoreRouting();
		await failSingle(run, stable, true, promoted);
	}
	await restoreRouting();
	hooks.onProgress(`canary ${desired.revisionId} promoted to stable`);
}

/**
 * Everything the agent checks before it touches the cluster. The shared policy first (POLICY_VIOLATION),
 * then the renderers themselves, which refuse (BAD_REQUEST) what the structured fields should have
 * excluded. Messages never carry secret contents, keys or hashes.
 */
export function validateWorkload(desired: DesiredWorkload): void {
	const violations = [
		...evaluateDesiredWorkload(desired),
		...kubernetesUnsupportedViolations(desired.spec),
	];
	if (hasErrors(violations)) {
		const rejected = violations
			.filter((v) => v.severity === "error")
			.map((v) => `${v.path}: ${v.message}`)
			.join("; ");
		throw new AppError("POLICY_VIOLATION", `Workload refused by policy: ${rejected}`);
	}
	if (desired.spec.scaling?.sleep.enabled === true) {
		// A sleeping workload needs the node's waker to answer for its hosts; Kubernetes nodes have none.
		throw new AppError(
			"POLICY_VIOLATION",
			"Workload refused by policy: scaling.sleep.enabled: Kubernetes nodes cannot put a workload to sleep, because nothing would answer requests and wake it. Autoscaling between 1 and the maximum works.",
		);
	}
	desired.spec.domains.forEach((d, i) => {
		// The ingress controller's certificate resolvers are cluster level (Helm values), so a DNS challenge cannot be
		// requested per workload. A wildcard host without a certificate would fall back to an HTTP challenge it cannot pass.
		if (d.dnsProviderId !== undefined || (d.wildcard === true && d.certificateId === undefined)) {
			throw new AppError(
				"POLICY_VIOLATION",
				`Workload refused by policy: domains.${i}: ${d.host} needs a DNS challenge, which Kubernetes nodes do not run per workload. Attach a custom certificate to the domain instead.`,
			);
		}
	});
	const primary = objectNames.primary(refOf(desired));
	buildPublishedService(desired, primary);
	buildPublishedPolicy(desired);
	buildConfigObjects(desired);
	buildBasicAuthSecret(desired);
	buildTlsSecrets(desired);
	routingMiddlewares(desired);
	buildIngresses(desired, primary);
	buildRedirectIngresses(desired, primary);
	buildWeightedRouting(desired, desired.spec.strategy.canaryPercent);
}

export async function applyWorkload(
	ctx: Ctx,
	desired: DesiredWorkload,
	hooks: ApplyHooks,
): Promise<WorkloadStatus> {
	validateWorkload(desired);

	const ref = refOf(desired);
	throwIfAborted(hooks.signal);
	await assertNotForeign(ctx, desired);
	hooks.onProgress(`preparing namespace ${scopeName(ref)}`);
	await ensureScope(ctx, desired);
	const support = await ensureSupport(ctx, desired);
	const existing = await listWorkloadDeployments(ctx, ref);
	const plan = planStrategy(desired, existing);
	if (plan.note) hooks.onProgress(`strategy: ${plan.note}`);
	log.info(
		{ workload: desired.name, strategy: plan.kind, revision: desired.revisionId },
		"applying workload",
	);

	const run: Run = { ctx, desired, hooks, support, existing };
	let held = false;
	switch (plan.kind) {
		case "recreate":
			await deploySingle(run, "Recreate");
			break;
		case "rolling":
			await deploySingle(run, "RollingUpdate");
			break;
		case "bluegreen":
			await deployBlueGreen(run);
			break;
		case "canary":
			if (desired.spec.strategy.slo) {
				await holdCanary(run);
				held = true;
			} else await deployCanary(run);
			break;
	}
	if (held) {
		// The stable Deployment still serves, so superseded config objects and the plain routing stay as they are.
		hooks.onProgress(
			"canary held: it runs next to the stable revision and awaits the rollout decision",
		);
		return workloadStatus(ctx, ref);
	}
	if (plan.kind !== "canary") await ensureRouting(ctx, desired, { kind: "plain" });
	// A canary left over from an interrupted earlier run must not outlive a normal deploy.
	if (
		plan.kind !== "canary" &&
		existing.some((d) => d.metadata?.labels?.[CANARY_LABEL] === "true")
	) {
		await removeCanary(ctx, desired);
	}
	await pruneSuperseded(ctx, desired);
	hooks.onProgress("rollout complete");
	return workloadStatus(ctx, ref);
}
