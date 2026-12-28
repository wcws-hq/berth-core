import { autoscaleState, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	effectiveMaxReplicas,
	isScalable,
	type Scaling,
	type ServiceSpec,
	type WorkloadStatus,
} from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { getOrgPolicy } from "../settings/service";
import {
	type AutoscaleRuntime,
	executeScale,
	markSleeping,
	markWoken,
	SCALE_TIMEOUT_MS,
	type ScaleMeta,
	type ServiceTarget,
} from "./actions";
import { decideReplicas, decideSleep } from "./decide";
import {
	getState,
	hasActiveDeployment,
	lastRealRequest,
	listCandidateIds,
	loadDeployed,
	pruneDecisions,
	requestRate,
	type StateRow,
	saveState,
	windowSamples,
} from "./store";

const log = getLogger("autoscale");

export type AutoscaleOptions = {
	/** How often the loop looks at every scalable service. */
	tickMs: number;
	/** Services looked at per tick. */
	batch: number;
	/** Scales running at once on one tick. */
	concurrency: number;
	/** Old history is trimmed every this many ticks. */
	pruneEveryTicks: number;
};

const DEFAULT_OPTIONS: AutoscaleOptions = {
	tickMs: 15_000,
	batch: 500,
	concurrency: 8,
	pruneEveryTicks: 240,
};

/** A status that arrives right after a service was put to sleep may still describe the awake service. */
const WAKE_GUARD_MS = 15_000;
/** Samples are never averaged over less than this, whatever the stabilization window says. */
const MIN_WINDOW_SEC = 30;

type Planned = { target: ServiceTarget; from: number; to: number; meta: ScaleMeta };

const isServing = (s: WorkloadStatus): boolean =>
	!s.asleep && s.desiredReplicas > 0 && (s.phase === "running" || s.phase === "degraded");

/**
 * The control loop of autoscaling and scale-to-zero. One tick looks at every service whose deployed spec scales or
 * sleeps and decides, from heartbeat metrics and request aggregates, whether to change its replica count
 * (`decide.ts` holds the arithmetic). The decisions are made inside one transaction that first takes a try-advisory
 * lock, so of any number of API instances exactly one decides per tick, and each decision claims its service
 * (`retry_after`) before anything is sent to a node: the same pattern as the schedule scheduler. The nodes are only
 * ever asked to run a replica count (`workload.scale`); a rollout is never started from here, and a service with a
 * deployment queued or running is left alone, which also covers a held canary.
 */
export class AutoscaleLoop {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private ticks = 0;
	private readonly opts: AutoscaleOptions;

	constructor(
		private readonly rt: AutoscaleRuntime,
		opts: Partial<AutoscaleOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "autoscale tick failed"),
			);
		};
		run();
		this.timer = setInterval(run, this.opts.tickMs);
		this.timer.unref();
	}

	/** Stop ticking and wait for the tick in progress. A scale already sent to a node keeps running there. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass. Returns how many scales this instance started. */
	async tick(): Promise<number> {
		const { rt } = this;
		const now = rt.now();
		const planned = await rt.db.transaction(async (tx) => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.autoscale')) as ok`,
			);
			if (!lock[0]?.ok) return [];
			const txRt: AutoscaleRuntime = { ...rt, db: tx };
			const policies = new Map<string, number | null>();
			const out: Planned[] = [];
			for (const id of await listCandidateIds(tx, this.opts.batch)) {
				try {
					const plan = await this.plan(txRt, id, now, policies);
					if (plan) out.push(plan);
				} catch (err) {
					log.error({ err, serviceId: id }, "autoscale could not evaluate a service");
				}
			}
			return out;
		});
		for (let i = 0; i < planned.length; i += this.opts.concurrency) {
			await Promise.all(
				planned.slice(i, i + this.opts.concurrency).map((p) =>
					// The failure is already recorded (decision and retry time); nothing else to do with it here.
					executeScale(rt, p.target, p.from, p.to, p.meta).catch(() => undefined),
				),
			);
		}
		this.ticks++;
		if (this.ticks % this.opts.pruneEveryTicks === 0) {
			const removed = await pruneDecisions(rt.db, now);
			if (removed > 0) log.info({ removed }, "pruned old autoscale decisions");
		}
		return planned.length;
	}

	private async plan(
		rt: AutoscaleRuntime,
		serviceId: string,
		now: Date,
		policies: Map<string, number | null>,
	): Promise<Planned | null> {
		const ctx = await loadServiceContext(rt.db, serviceId);
		const nodeId = ctx.svc.nodeId;
		const hub = rt.hub();
		if (!nodeId || !hub?.isOnline(nodeId)) return null;
		const deployed = await loadDeployed(rt.db, serviceId);
		const scaling = deployed?.spec.scaling;
		if (!deployed || !isScalable(scaling)) return null;
		if (await hasActiveDeployment(rt.db, serviceId)) return null;
		const status = hub.latestStatuses(nodeId).find((s) => s.workloadId === serviceId);
		if (!status) return null;

		const key = { serviceId, organizationId: ctx.organizationId };
		const target: ServiceTarget = { ...key, nodeId, ref: workloadRef(ctx) };
		let row = await getState(rt.db, serviceId);
		row ??= await saveState(
			rt.db,
			key,
			{
				state: status.asleep ? "asleep" : "awake",
				currentReplicas: status.asleep ? 0 : Math.max(1, status.desiredReplicas),
				specReplicas: deployed.spec.replicas,
			},
			now,
		);
		if (row.state === "asleep") {
			const settled =
				row.asleepSince === null || now.getTime() - row.asleepSince.getTime() > WAKE_GUARD_MS;
			if (settled && isServing(status)) await markWoken(rt, key, status);
			return null;
		}
		if (status.asleep) {
			await markSleeping(rt, row);
			return null;
		}
		if (row.holdUntil && row.holdUntil > now) return null;
		if (row.retryAfter && row.retryAfter > now) return null;

		const claim = async (planned: Planned): Promise<Planned> => {
			await saveState(
				rt.db,
				key,
				{ retryAfter: new Date(now.getTime() + SCALE_TIMEOUT_MS + 30_000) },
				now,
			);
			return planned;
		};
		const current = status.desiredReplicas > 0 ? status.desiredReplicas : row.currentReplicas;

		if (scaling.sleep.enabled) {
			const sleep = await this.sleepVerdict(
				rt,
				row,
				deployed.spec,
				scaling,
				deployed.finishedAt,
				now,
			);
			if (sleep.sleep) {
				return claim({
					target,
					from: current,
					to: 0,
					meta: { trigger: "auto", action: "sleep", reason: sleep.reason, signals: sleep.signals },
				});
			}
		}
		if (scaling.mode !== "auto") return null;

		const policyMax = await this.policyMax(rt, ctx.organizationId, policies);
		const windowSec = Math.max(scaling.stabilizationSec, MIN_WINDOW_SEC);
		const nowMs = now.getTime();
		const awakeSinceMs = Math.max(deployed.finishedAt.getTime(), row.lastScaleUpAt?.getTime() ?? 0);
		const samples = await windowSamples(
			rt.db,
			ctx.organizationId,
			serviceId,
			nowMs - windowSec * 1000,
		);
		// The request rate is only trusted once the service has been awake for the whole window it covers.
		const wantsRate = scaling.target.requestsPerReplicaPerSec !== undefined;
		const rate =
			wantsRate && nowMs - awakeSinceMs >= Math.max(windowSec, 60) * 1000
				? await requestRate(rt.db, ctx.organizationId, serviceId, windowSec, nowMs)
				: null;
		const decision = decideReplicas({
			scaling,
			maxReplicas: effectiveMaxReplicas(scaling, policyMax ?? undefined),
			resources: deployed.spec.resources,
			current,
			ready: status.readyReplicas,
			samples,
			requestsPerSec: rate,
			nowMs,
			lastScaleUpMs: row.lastScaleUpAt?.getTime() ?? null,
			lastScaleDownMs: row.lastScaleDownAt?.getTime() ?? null,
		});
		if (decision.action === "hold") return null;
		return claim({
			target,
			from: current,
			to: decision.to,
			meta: {
				trigger: "auto",
				action: decision.action === "up" ? "scale_up" : "scale_down",
				reason: decision.reason,
				signals: decision.signals,
			},
		});
	}

	private async policyMax(
		rt: AutoscaleRuntime,
		organizationId: string,
		cache: Map<string, number | null>,
	): Promise<number | null> {
		const known = cache.get(organizationId);
		if (known !== undefined) return known;
		const max = (await getOrgPolicy(rt.db, organizationId)).maxReplicas;
		cache.set(organizationId, max);
		return max;
	}

	private async sleepVerdict(
		rt: AutoscaleRuntime,
		row: StateRow,
		spec: ServiceSpec,
		scaling: Scaling,
		deployedAt: Date,
		now: Date,
	) {
		const nowMs = now.getTime();
		const since = nowMs - scaling.sleep.idleMinutes * 60_000;
		const last = await lastRealRequest(rt.db, row.organizationId, row.serviceId, spec, since);
		const verdict = decideSleep({
			sleep: scaling.sleep,
			nowMs,
			awakeSinceMs: Math.max(deployedAt.getTime(), row.lastScaleUpAt?.getTime() ?? 0),
			lastRequestMs: last?.getTime() ?? null,
		});
		return {
			...verdict,
			signals: {
				cpuPercent: null,
				memoryPercent: null,
				requestsPerReplicaPerSec: null,
				readyReplicas: row.currentReplicas,
				wanted: { cpu: null, memory: null, requests: null },
				idleMinutes: Math.round(verdict.idleMinutes * 10) / 10,
			},
		};
	}
}

/**
 * A node reported a status. A service the control plane has asleep that is now serving was woken by its waker (or a
 * restart): flip the row once and say so. Only the service's own node can wake it.
 */
export async function onNodeStatus(
	rt: AutoscaleRuntime,
	nodeId: string,
	status: WorkloadStatus,
): Promise<void> {
	if (!isServing(status)) return;
	const [row] = await rt.db
		.select({
			organizationId: autoscaleState.organizationId,
			asleepSince: autoscaleState.asleepSince,
		})
		.from(autoscaleState)
		.innerJoin(service, eq(service.id, autoscaleState.serviceId))
		.where(
			and(
				eq(autoscaleState.serviceId, status.workloadId),
				eq(autoscaleState.state, "asleep"),
				eq(service.nodeId, nodeId),
			),
		)
		.limit(1);
	if (!row) return;
	if (row.asleepSince && rt.now().getTime() - row.asleepSince.getTime() <= WAKE_GUARD_MS) return;
	await markWoken(rt, { serviceId: status.workloadId, organizationId: row.organizationId }, status);
}
