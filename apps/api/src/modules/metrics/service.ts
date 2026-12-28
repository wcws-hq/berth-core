import { deployment, metricSample, node, type ScopedRepo, service } from "@wcws/db";
import { AppError, DEPLOYMENT_TERMINAL, type WorkloadPhase } from "@wcws/shared";
import { and, count, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import type { Deps } from "../../deps";
import { tryGetGatewayHub } from "../gateway/hub";
import { deriveStatus } from "../node/service";

const MAX_SPAN_MS = 31 * 24 * 3_600_000;
const MAX_POINTS = 1000;
const DEFAULT_SPAN_MS = 3_600_000;
const TARGET_POINTS = 300;
/** Samples older than this do not count as "current" in the overview. */
const FRESH_MS = 2 * 60_000;

export type SeriesRange = { from?: string; to?: string; stepSec?: number };

export type Series = {
	from: string;
	to: string;
	stepSec: number;
	/** Bucket start times, epoch milliseconds. Every array below has the same length; null means no sample. */
	t: number[];
	cpuPercent: Array<number | null>;
	memoryBytes: Array<number | null>;
	memoryLimitBytes: Array<number | null>;
	diskBytes: Array<number | null>;
	netRxBytesPerSec: Array<number | null>;
	netTxBytesPerSec: Array<number | null>;
};

export type ResolvedRange = { fromMs: number; toMs: number; stepSec: number };

/** Defaults to the last hour; the step grows so a chart never receives more than 1000 points. */
export function resolveRange(range: SeriesRange, now: number = Date.now()): ResolvedRange {
	const toMs = range.to ? Date.parse(range.to) : now;
	const fromMs = range.from ? Date.parse(range.from) : toMs - DEFAULT_SPAN_MS;
	if (!(fromMs < toMs)) throw new AppError("BAD_REQUEST", "`from` must be before `to`.");
	const span = toMs - fromMs;
	if (span > MAX_SPAN_MS) throw new AppError("BAD_REQUEST", "The range is limited to 31 days.");
	const wanted = range.stepSec ?? Math.max(5, Math.ceil(span / 1000 / TARGET_POINTS));
	// The grid is aligned to the step, so it can hold one bucket more than span / step; leave room for it.
	const stepSec = Math.max(wanted, Math.ceil(span / 1000 / (MAX_POINTS - 1)));
	return { fromMs, toMs, stepSec };
}

function rate(counter: Array<number | null>, stepSec: number): Array<number | null> {
	return counter.map((value, i) => {
		const prev = i > 0 ? counter[i - 1] : null;
		if (value === null || prev === null || prev === undefined || value < prev) return null;
		return (value - prev) / stepSec;
	});
}

/** Bucketed averages for either one node (service id null) or one service. The scope filter must include the organization. */
export async function querySeries(
	db: Deps["db"],
	repo: ScopedRepo,
	target: { nodeId: string } | { serviceId: string },
	range: ResolvedRange,
): Promise<Series> {
	const { fromMs, toMs, stepSec } = range;
	const step = sql`${stepSec}::float8`;
	const bucket = sql<number>`(floor(extract(epoch from ${metricSample.ts}) / ${step}) * ${step})::float8`;
	const scope =
		"nodeId" in target
			? and(eq(metricSample.nodeId, target.nodeId), isNull(metricSample.serviceId))
			: eq(metricSample.serviceId, target.serviceId);
	const rows = await db
		.select({
			bucket,
			cpu: sql<number | null>`avg(${metricSample.cpuPercent})::float8`,
			mem: sql<number | null>`avg(${metricSample.memoryBytes})::float8`,
			memLimit: sql<number | null>`max(${metricSample.memoryLimitBytes})::float8`,
			disk: sql<number | null>`avg(${metricSample.diskBytes})::float8`,
			rx: sql<number | null>`max(${metricSample.netRxBytes})::float8`,
			tx: sql<number | null>`max(${metricSample.netTxBytes})::float8`,
		})
		.from(metricSample)
		.where(
			repo.where(
				metricSample,
				scope,
				gte(metricSample.ts, new Date(fromMs)),
				lt(metricSample.ts, new Date(toMs)),
			),
		)
		.groupBy(sql`1`)
		.orderBy(sql`1`);

	const startSec = Math.floor(fromMs / 1000 / stepSec) * stepSec;
	const count = Math.max(1, Math.ceil((toMs / 1000 - startSec) / stepSec));
	const blank = (): Array<number | null> => new Array<number | null>(count).fill(null);
	const series = {
		cpuPercent: blank(),
		memoryBytes: blank(),
		memoryLimitBytes: blank(),
		diskBytes: blank(),
		rx: blank(),
		tx: blank(),
	};
	for (const r of rows) {
		const i = Math.round((r.bucket - startSec) / stepSec);
		if (i < 0 || i >= count) continue;
		series.cpuPercent[i] = r.cpu;
		series.memoryBytes[i] = r.mem;
		series.memoryLimitBytes[i] = r.memLimit;
		series.diskBytes[i] = r.disk;
		series.rx[i] = r.rx;
		series.tx[i] = r.tx;
	}
	return {
		from: new Date(fromMs).toISOString(),
		to: new Date(toMs).toISOString(),
		stepSec,
		t: Array.from({ length: count }, (_, i) => (startSec + i * stepSec) * 1000),
		cpuPercent: series.cpuPercent,
		memoryBytes: series.memoryBytes,
		memoryLimitBytes: series.memoryLimitBytes,
		diskBytes: series.diskBytes,
		netRxBytesPerSec: rate(series.rx, stepSec),
		netTxBytesPerSec: rate(series.tx, stepSec),
	};
}

export type Overview = {
	nodes: { total: number; online: number; offline: number; pending: number; revoked: number };
	services: {
		total: number;
		running: number;
		degraded: number;
		failed: number;
		stopped: number;
		starting: number;
		/** Desired running but no live status (node offline or nothing reported yet). */
		unknown: number;
	};
	/** From the latest sample of each node that reported in the last two minutes. */
	resources: {
		nodesReporting: number;
		cpuPercentAvg: number | null;
		memoryUsedBytes: number;
		memoryTotalBytes: number;
	};
	/** Deployments created in the last 24 hours. */
	deployments: {
		total: number;
		succeeded: number;
		failed: number;
		rolledBack: number;
		active: number;
	};
};

const startingPhases: ReadonlySet<WorkloadPhase> = new Set(["pending", "pulling", "starting"]);

export async function buildOverview(
	db: Deps["db"],
	repo: ScopedRepo,
	now: Date = new Date(),
): Promise<Overview> {
	const hub = tryGetGatewayHub();
	const nodeRows = await repo.query(node, {});
	const nodes = { total: nodeRows.length, online: 0, offline: 0, pending: 0, revoked: 0 };
	for (const n of nodeRows) nodes[deriveStatus(n, hub?.isOnline(n.id) ?? false)]++;

	// A status only counts when the node that reported it is the node the service is placed on.
	const live = new Map<string, WorkloadPhase>();
	for (const n of nodeRows) {
		for (const s of hub?.latestStatuses(n.id) ?? []) live.set(`${n.id}:${s.workloadId}`, s.phase);
	}
	const serviceRows = await db
		.select({ id: service.id, desiredState: service.desiredState, nodeId: service.nodeId })
		.from(service)
		.where(repo.where(service));
	const services = {
		total: serviceRows.length,
		running: 0,
		degraded: 0,
		failed: 0,
		stopped: 0,
		starting: 0,
		unknown: 0,
	};
	for (const s of serviceRows) {
		const phase = live.get(`${s.nodeId}:${s.id}`);
		if (s.desiredState === "stopped" || phase === "stopped") services.stopped++;
		else if (phase === undefined) services.unknown++;
		else if (phase === "running") services.running++;
		else if (phase === "degraded") services.degraded++;
		else if (phase === "failed") services.failed++;
		else if (startingPhases.has(phase)) services.starting++;
	}

	const latest = await db
		.selectDistinctOn([metricSample.nodeId], {
			cpu: metricSample.cpuPercent,
			mem: metricSample.memoryBytes,
			memLimit: metricSample.memoryLimitBytes,
		})
		.from(metricSample)
		.where(
			repo.where(
				metricSample,
				isNull(metricSample.serviceId),
				gte(metricSample.ts, new Date(now.getTime() - FRESH_MS)),
			),
		)
		.orderBy(metricSample.nodeId, desc(metricSample.ts));
	const cpus = latest.flatMap((r) => (r.cpu === null ? [] : [r.cpu]));
	const resources = {
		nodesReporting: latest.length,
		cpuPercentAvg: cpus.length > 0 ? cpus.reduce((a, b) => a + b, 0) / cpus.length : null,
		memoryUsedBytes: latest.reduce((a, r) => a + (r.mem ?? 0), 0),
		memoryTotalBytes: latest.reduce((a, r) => a + (r.memLimit ?? 0), 0),
	};

	const byStatus = await db
		.select({ status: deployment.status, n: count() })
		.from(deployment)
		.where(
			repo.where(deployment, gte(deployment.createdAt, new Date(now.getTime() - 24 * 3_600_000))),
		)
		.groupBy(deployment.status);
	const deployments = { total: 0, succeeded: 0, failed: 0, rolledBack: 0, active: 0 };
	for (const { status, n } of byStatus) {
		deployments.total += n;
		if (status === "succeeded") deployments.succeeded += n;
		else if (status === "failed") deployments.failed += n;
		else if (status === "rolled_back") deployments.rolledBack += n;
		else if (!(DEPLOYMENT_TERMINAL as readonly string[]).includes(status)) deployments.active += n;
	}
	return { nodes, services, resources, deployments };
}
