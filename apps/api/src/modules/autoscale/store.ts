import {
	type AutoscaleAction,
	type AutoscaleSignals,
	type AutoscaleTrigger,
	autoscaleDecision,
	autoscaleState,
	type DbOrTx as Database,
	deployment,
	metricSample,
	requestLog,
	requestMinute,
	service,
	serviceRevision,
} from "@wcws/db";
import type { ServiceSpec } from "@wcws/shared";
import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { PENDING_OR_RUNNING } from "../deploy/state";
import type { Sample } from "./decide";

export type StateRow = typeof autoscaleState.$inferSelect;
export type DecisionRow = typeof autoscaleDecision.$inferSelect;

/** Rows of history kept per service, and the age past which none is kept. */
export const HISTORY_ROWS_PER_SERVICE = 200;
const HISTORY_RETENTION_DAYS = 30;

const MIB = 1024 * 1024;

export async function getState(db: Database, serviceId: string): Promise<StateRow | null> {
	return (
		(
			await db.select().from(autoscaleState).where(eq(autoscaleState.serviceId, serviceId)).limit(1)
		)[0] ?? null
	);
}

export type StatePatch = Partial<Omit<StateRow, "serviceId" | "organizationId">>;

/** Create the row of a service or change the fields given. Returns the row as stored. */
export async function saveState(
	db: Database,
	key: { serviceId: string; organizationId: string },
	patch: StatePatch,
	now: Date,
): Promise<StateRow> {
	const [row] = await db
		.insert(autoscaleState)
		.values({ ...key, ...patch, updatedAt: now })
		.onConflictDoUpdate({
			target: autoscaleState.serviceId,
			set: { ...patch, updatedAt: now },
			// A row of another organization is never touched, whatever the service id says.
			setWhere: eq(autoscaleState.organizationId, key.organizationId),
		})
		.returning();
	if (!row) throw new Error("the autoscale state could not be stored");
	return row;
}

export async function removeState(db: Database, serviceId: string): Promise<void> {
	await db.delete(autoscaleState).where(eq(autoscaleState.serviceId, serviceId));
}

export type NewDecision = {
	organizationId: string;
	serviceId: string;
	trigger: AutoscaleTrigger;
	action: AutoscaleAction;
	fromReplicas: number;
	toReplicas: number;
	reason: string;
	signals: AutoscaleSignals | null;
};

/** Append a decision and trim the service's history to its cap, so the table stays bounded. */
export async function recordDecision(db: Database, d: NewDecision, now: Date): Promise<void> {
	await db.insert(autoscaleDecision).values({ ...d, reason: d.reason.slice(0, 500), ts: now });
	const [edge] = await db
		.select({ id: autoscaleDecision.id })
		.from(autoscaleDecision)
		.where(eq(autoscaleDecision.serviceId, d.serviceId))
		.orderBy(desc(autoscaleDecision.id))
		.offset(HISTORY_ROWS_PER_SERVICE)
		.limit(1);
	if (edge) {
		await db
			.delete(autoscaleDecision)
			.where(and(eq(autoscaleDecision.serviceId, d.serviceId), lte(autoscaleDecision.id, edge.id)));
	}
}

/** Remove decisions past the retention window. Returns how many went. */
export async function pruneDecisions(db: Database, now: Date): Promise<number> {
	const cutoff = new Date(now.getTime() - HISTORY_RETENTION_DAYS * 86_400_000);
	const removed = await db
		.delete(autoscaleDecision)
		.where(lt(autoscaleDecision.ts, cutoff))
		.returning({ id: autoscaleDecision.id });
	return removed.length;
}

export async function listDecisions(
	db: Database,
	organizationId: string,
	serviceId: string,
	opts: { limit: number; beforeId?: number },
): Promise<DecisionRow[]> {
	return db
		.select()
		.from(autoscaleDecision)
		.where(
			and(
				eq(autoscaleDecision.organizationId, organizationId),
				eq(autoscaleDecision.serviceId, serviceId),
				opts.beforeId === undefined ? undefined : lt(autoscaleDecision.id, opts.beforeId),
			),
		)
		.orderBy(desc(autoscaleDecision.id))
		.limit(opts.limit);
}

/** Decisions of a service inside a window, oldest first, with the last one before it (the count the window starts at). */
export async function decisionsInWindow(
	db: Database,
	organizationId: string,
	serviceId: string,
	from: Date,
	to: Date,
): Promise<{ before: DecisionRow | null; inside: DecisionRow[] }> {
	const scope = and(
		eq(autoscaleDecision.organizationId, organizationId),
		eq(autoscaleDecision.serviceId, serviceId),
	);
	const [before] = await db
		.select()
		.from(autoscaleDecision)
		.where(and(scope, lt(autoscaleDecision.ts, from)))
		.orderBy(desc(autoscaleDecision.ts), desc(autoscaleDecision.id))
		.limit(1);
	const inside = await db
		.select()
		.from(autoscaleDecision)
		.where(and(scope, gte(autoscaleDecision.ts, from), lt(autoscaleDecision.ts, to)))
		.orderBy(asc(autoscaleDecision.ts), asc(autoscaleDecision.id))
		.limit(HISTORY_ROWS_PER_SERVICE);
	return { before: before ?? null, inside };
}

/** Services the loop has something to say about: the spec asks for scaling, or a state row exists. Running services only. */
export async function listCandidateIds(db: Database, limit: number): Promise<string[]> {
	const rows = await db
		.select({ id: service.id })
		.from(service)
		.where(
			and(
				eq(service.desiredState, "running"),
				sql`${service.nodeId} is not null`,
				sql`(${service.spec} -> 'scaling' is not null or exists (select 1 from autoscale_state a where a.service_id = ${service.id}))`,
			),
		)
		.orderBy(asc(service.id))
		.limit(limit);
	return rows.map((r) => r.id);
}

export type Deployed = { spec: ServiceSpec; finishedAt: Date };

/** The spec of the revision that last deployed successfully: what actually runs on the node. */
export async function loadDeployed(db: Database, serviceId: string): Promise<Deployed | null> {
	const row = (
		await db
			.select({ spec: serviceRevision.spec, finishedAt: deployment.finishedAt })
			.from(deployment)
			.innerJoin(serviceRevision, eq(serviceRevision.id, deployment.revisionId))
			.where(and(eq(deployment.serviceId, serviceId), eq(deployment.status, "succeeded")))
			.orderBy(desc(deployment.finishedAt))
			.limit(1)
	)[0];
	return row?.finishedAt ? { spec: row.spec, finishedAt: row.finishedAt } : null;
}

/** A deployment (including a held canary) is queued or running for the service. */
export async function hasActiveDeployment(db: Database, serviceId: string): Promise<boolean> {
	const rows = await db
		.select({ id: deployment.id })
		.from(deployment)
		.where(
			and(eq(deployment.serviceId, serviceId), inArray(deployment.status, [...PENDING_OR_RUNNING])),
		)
		.limit(1);
	return rows.length > 0;
}

/** Workload CPU and memory at each heartbeat since `sinceMs`, oldest first. Samples of the organization's service only. */
export async function windowSamples(
	db: Database,
	organizationId: string,
	serviceId: string,
	sinceMs: number,
): Promise<Sample[]> {
	const rows = await db
		.select({ cpu: metricSample.cpuPercent, memory: metricSample.memoryBytes })
		.from(metricSample)
		.where(
			and(
				eq(metricSample.organizationId, organizationId),
				eq(metricSample.serviceId, serviceId),
				gte(metricSample.ts, new Date(sinceMs)),
			),
		)
		.orderBy(asc(metricSample.ts));
	return rows.flatMap((r) =>
		r.cpu === null || r.memory === null ? [] : [{ cpuPercent: r.cpu, memoryMiB: r.memory / MIB }],
	);
}

const MINUTE_MS = 60_000;

/**
 * Requests per second over the last whole minutes that cover `windowSec`, from the per-minute aggregates. The minute
 * in progress is left out, so a partial minute never reads as a lull.
 */
export async function requestRate(
	db: Database,
	organizationId: string,
	serviceId: string,
	windowSec: number,
	nowMs: number,
): Promise<number> {
	const minutes = Math.max(1, Math.ceil(windowSec / 60));
	const end = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
	const start = end - minutes * MINUTE_MS;
	const [row] = await db
		.select({ total: sql<number>`coalesce(sum(${requestMinute.total}), 0)::int` })
		.from(requestMinute)
		.where(
			and(
				eq(requestMinute.organizationId, organizationId),
				eq(requestMinute.serviceId, serviceId),
				gte(requestMinute.minute, new Date(start)),
				lt(requestMinute.minute, new Date(end)),
			),
		);
	return (row?.total ?? 0) / (minutes * 60);
}

/** Paths that are probes, not visitors: health endpoints the service names or the platform and monitors conventionally use. */
const PROBE_PATHS = ["/health", "/healthz", "/readyz", "/livez", "/ping", "/_health"];

/**
 * When the service last answered a request that counts as use, or null. Health probes (GET or HEAD on the health
 * path of the spec, or on a conventional probe path) do not count: a monitor must not keep a service awake.
 */
export async function lastRealRequest(
	db: Database,
	organizationId: string,
	serviceId: string,
	spec: ServiceSpec,
	sinceMs: number,
): Promise<Date | null> {
	const probePaths = [...PROBE_PATHS];
	if (spec.health?.type === "http") probePaths.push(spec.health.path);
	const [row] = await db
		.select({ ts: sql<Date | null>`max(${requestLog.ts})` })
		.from(requestLog)
		.where(
			and(
				eq(requestLog.organizationId, organizationId),
				eq(requestLog.serviceId, serviceId),
				gte(requestLog.ts, new Date(sinceMs)),
				sql`not (${requestLog.method} in ('GET', 'HEAD') and ${requestLog.path} in (${sql.join(
					probePaths.map((p) => sql`${p}`),
					sql`, `,
				)}))`,
			),
		);
	return row?.ts ? new Date(row.ts) : null;
}
