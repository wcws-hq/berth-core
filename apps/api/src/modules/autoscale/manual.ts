import { node, service } from "@wcws/db";
import {
	AppError,
	awakeFloor,
	canonicalize,
	effectiveMaxReplicas,
	isScalable,
	type Scaling,
	type WorkloadStatus,
	wakeReplicas,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { tryGetGatewayHub } from "../gateway/hub";
import { getOrgPolicy } from "../settings/service";
import { type AutoscaleRuntime, executeScale, type ServiceTarget } from "./actions";
import {
	decisionsInWindow,
	getState,
	hasActiveDeployment,
	listDecisions,
	loadDeployed,
} from "./store";

const runtimeOf = (ctx: Pick<OrgContext, "deps">): AutoscaleRuntime => ({
	db: ctx.deps.db,
	hub: tryGetGatewayHub,
	now: () => new Date(),
});

const statusOf = (nodeId: string | null, serviceId: string): WorkloadStatus | undefined =>
	nodeId === null
		? undefined
		: tryGetGatewayHub()
				?.latestStatuses(nodeId)
				.find((s) => s.workloadId === serviceId);

export type AutoscaleView = {
	/** The deployed revision autoscales or can sleep. When false, nothing else here is meaningful. */
	scalable: boolean;
	mode: "fixed" | "auto";
	sleepEnabled: boolean;
	/** `off` when the loop has no state (never deployed with scaling, or not reported yet). */
	state: "awake" | "asleep" | "off";
	asleepSince: string | null;
	readyReplicas: number | null;
	desiredReplicas: number | null;
	minReplicas: number | null;
	maxReplicas: number | null;
	holdUntil: string | null;
	lastError: string | null;
	/** The saved spec scales differently from what is deployed: a deploy applies the change. */
	pendingDeploy: boolean;
	/** The node can run the waker (a Docker agent that reported the `sleep` capability). */
	nodeCanSleep: boolean;
	lastScaleUpAt: string | null;
	lastScaleDownAt: string | null;
};

const dateOrNull = (d: Date | null | undefined): string | null => (d ? iso(d) : null);

/** What the Overview and the Scaling section show: loop state next to what the node reports. */
export async function getView(ctx: OrgContext, serviceId: string): Promise<AutoscaleView> {
	const svc = found(await ctx.repo.selectOne(service, eq(service.id, serviceId)), "Service");
	const deployed = await loadDeployed(ctx.deps.db, serviceId);
	const scaling = deployed?.spec.scaling;
	const targetNode = svc.nodeId
		? await ctx.repo.selectOne(node, eq(node.id, svc.nodeId))
		: undefined;
	const nodeCanSleep = targetNode?.capabilities.includes("sleep") === true;
	const pendingDeploy = canonicalize(svc.spec.scaling ?? null) !== canonicalize(scaling ?? null);
	if (!deployed || !isScalable(scaling)) {
		return {
			scalable: false,
			mode: "fixed",
			sleepEnabled: false,
			state: "off",
			asleepSince: null,
			readyReplicas: null,
			desiredReplicas: null,
			minReplicas: null,
			maxReplicas: null,
			holdUntil: null,
			lastError: null,
			pendingDeploy,
			nodeCanSleep,
			lastScaleUpAt: null,
			lastScaleDownAt: null,
		};
	}
	const [row, policy] = await Promise.all([
		getState(ctx.deps.db, serviceId),
		getOrgPolicy(ctx.deps.db, ctx.org.orgId),
	]);
	const status = statusOf(svc.nodeId, serviceId);
	return {
		scalable: true,
		mode: scaling.mode,
		sleepEnabled: scaling.sleep.enabled,
		state: row?.state ?? "off",
		asleepSince: dateOrNull(row?.asleepSince),
		readyReplicas: status?.readyReplicas ?? null,
		desiredReplicas: status?.desiredReplicas ?? null,
		minReplicas: scaling.mode === "auto" ? awakeFloor(scaling) : null,
		maxReplicas:
			scaling.mode === "auto"
				? effectiveMaxReplicas(scaling, policy.maxReplicas ?? undefined)
				: null,
		holdUntil: row?.holdUntil && row.holdUntil > new Date() ? iso(row.holdUntil) : null,
		lastError: row?.lastError ?? null,
		pendingDeploy,
		nodeCanSleep,
		lastScaleUpAt: dateOrNull(row?.lastScaleUpAt),
		lastScaleDownAt: dateOrNull(row?.lastScaleDownAt),
	};
}

export async function listHistory(
	ctx: OrgContext,
	serviceId: string,
	page: { limit: number; cursor?: string },
) {
	found(await ctx.repo.selectOne(service, eq(service.id, serviceId)), "Service");
	const beforeId = page.cursor === undefined ? undefined : Number(page.cursor);
	if (beforeId !== undefined && !Number.isSafeInteger(beforeId)) {
		throw new AppError("BAD_REQUEST", "Invalid pagination cursor");
	}
	const rows = await listDecisions(ctx.deps.db, ctx.org.orgId, serviceId, {
		limit: page.limit + 1,
		beforeId,
	});
	const items = rows.slice(0, page.limit).map((r) => ({
		id: r.id,
		at: iso(r.ts),
		trigger: r.trigger,
		action: r.action,
		fromReplicas: r.fromReplicas,
		toReplicas: r.toReplicas,
		reason: r.reason,
		signals: r.signals,
	}));
	const last = items[items.length - 1];
	return { items, nextCursor: rows.length > page.limit && last ? String(last.id) : null };
}

export type ReplicaPoint = { t: number; replicas: number };

/** The replica count over a window as a step series: the count the window starts at, then each change. */
export async function replicaSeries(
	ctx: OrgContext,
	serviceId: string,
	fromMs: number,
	toMs: number,
): Promise<ReplicaPoint[]> {
	const svc = found(await ctx.repo.selectOne(service, eq(service.id, serviceId)), "Service");
	const { before, inside } = await decisionsInWindow(
		ctx.deps.db,
		ctx.org.orgId,
		serviceId,
		new Date(fromMs),
		new Date(toMs),
	);
	const status = statusOf(svc.nodeId, serviceId);
	const start = before?.toReplicas ?? inside[0]?.fromReplicas ?? status?.desiredReplicas ?? null;
	const points: ReplicaPoint[] = [];
	if (start !== null) points.push({ t: fromMs, replicas: start });
	for (const d of inside) points.push({ t: d.ts.getTime(), replicas: d.toReplicas });
	return points;
}

async function manualContext(ctx: OrgContext, serviceId: string) {
	const svc = found(await ctx.repo.selectOne(service, eq(service.id, serviceId)), "Service");
	const deployed = await loadDeployed(ctx.deps.db, serviceId);
	const scaling = deployed?.spec.scaling;
	if (!deployed || !isScalable(scaling)) {
		throw new AppError(
			"BAD_REQUEST",
			"This service does not autoscale or sleep yet. Turn that on in its Scaling settings and deploy it first.",
		);
	}
	if (!svc.nodeId) throw new AppError("BAD_REQUEST", "The service has no node.");
	if (!tryGetGatewayHub()?.isOnline(svc.nodeId)) {
		throw new AppError("AGENT_OFFLINE", "The node is offline.");
	}
	if (await hasActiveDeployment(ctx.deps.db, serviceId)) {
		throw new AppError(
			"CONFLICT",
			"A deployment is running for this service. Try again when it finishes.",
		);
	}
	const sctx = await loadServiceContext(ctx.deps.db, serviceId);
	const target: ServiceTarget = {
		serviceId,
		organizationId: ctx.org.orgId,
		nodeId: svc.nodeId,
		ref: workloadRef(sctx),
	};
	const state = await getState(ctx.deps.db, serviceId);
	const status = statusOf(svc.nodeId, serviceId);
	const current =
		status && status.desiredReplicas > 0 ? status.desiredReplicas : (state?.currentReplicas ?? 0);
	return { svc, deployed, scaling, target, state, current };
}

/** Pauses the loop after a manual change for the scale down cooldown (at least a minute). */
const holdMsFor = (scaling: Scaling): number => Math.max(scaling.scaleDownCooldownSec, 60) * 1000;

/** A person sets the replica count (or zero, to sleep). Audited, recorded in the history and holds the loop off for a while. */
export async function scaleManually(ctx: OrgContext, serviceId: string, replicas: number) {
	const { svc, deployed, scaling, target, state, current } = await manualContext(ctx, serviceId);
	const policy = await getOrgPolicy(ctx.deps.db, ctx.org.orgId);
	const max = effectiveMaxReplicas(scaling, policy.maxReplicas ?? undefined);
	if (replicas === 0) {
		if (!scaling.sleep.enabled) {
			throw new AppError(
				"BAD_REQUEST",
				"Only a service with sleep turned on can be scaled to zero.",
			);
		}
	} else if (replicas > max || (scaling.mode === "auto" && replicas < awakeFloor(scaling))) {
		const floor = scaling.mode === "auto" ? awakeFloor(scaling) : 1;
		throw new AppError("BAD_REQUEST", `Replicas must be between ${floor} and ${max}.`);
	}
	if (replicas === current && (state?.state ?? "awake") === (replicas === 0 ? "asleep" : "awake")) {
		return { replicas, changed: false as const };
	}
	const action = replicas === 0 ? "sleep" : replicas > current ? "scale_up" : "scale_down";
	await executeScale(runtimeOf(ctx), target, current, replicas, {
		trigger: "manual",
		action,
		reason: `${ctx.user.email} set the service to ${replicas} replica(s).`,
		signals: null,
		holdMs: holdMsFor(scaling),
	});
	await audit.record(ctx, {
		action: "service.scale",
		resourceType: "service",
		resourceId: svc.id,
		resourceName: svc.name,
		metadata: {
			from: current,
			to: replicas,
			mode: scaling.mode,
			specReplicas: deployed.spec.replicas,
		},
	});
	return { replicas, changed: true as const };
}

/** The "Wake now" button: scale a sleeping service up to its wake count. Audited like any manual override. */
export async function wakeManually(ctx: OrgContext, serviceId: string) {
	const { svc, deployed, scaling, target, state, current } = await manualContext(ctx, serviceId);
	const status = statusOf(svc.nodeId, serviceId);
	if (state?.state !== "asleep" && status?.asleep !== true) {
		throw new AppError("CONFLICT", "The service is awake already.");
	}
	const to = wakeReplicas(scaling, deployed.spec.replicas);
	await executeScale(runtimeOf(ctx), target, current, to, {
		trigger: "manual",
		action: "wake",
		reason: `${ctx.user.email} woke the service.`,
		signals: null,
		holdMs: holdMsFor(scaling),
	});
	await audit.record(ctx, {
		action: "service.wake",
		resourceType: "service",
		resourceId: svc.id,
		resourceName: svc.name,
		metadata: { replicas: to },
	});
	return { replicas: to };
}
