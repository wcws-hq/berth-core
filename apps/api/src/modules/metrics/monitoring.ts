import {
	environment,
	metricSample,
	node,
	notificationRule,
	project,
	type ScopedRepo,
	service,
} from "@wcws/db";
import {
	type MemoryCommitment,
	memoryCommitment,
	serviceMemoryMiB,
	type WorkloadPhase,
} from "@wcws/shared";
import { eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import type { Deps } from "../../deps";
import { tryGetGatewayHub } from "../gateway/hub";
import { querySeries, type ResolvedRange, type Series } from "./service";

/** More nodes than this are not aggregated in one request. */
const MAX_AGGREGATED_NODES = 50;
/** A sample older than this is not "live". */
const FRESH_MS = 2 * 60_000;
const MAX_CONTAINERS = 200;

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

/**
 * Several nodes on one time grid (the same range gives the same buckets): CPU is the mean of the nodes that
 * reported in the bucket, memory, its limit and disk are summed, and network is the sum of each node's rate.
 * A bucket nobody reported in stays empty (a gap, not a zero).
 */
export function aggregateSeries(all: readonly Series[]): Series {
	const first = all[0];
	if (!first) {
		throw new Error("aggregateSeries needs at least one series");
	}
	const column = (pick: (s: Series) => Array<number | null>, combine: (v: number[]) => number) =>
		first.t.map((_, i) => {
			const present = all.flatMap((s) => {
				const v = pick(s)[i];
				return v === null || v === undefined ? [] : [v];
			});
			return present.length === 0 ? null : combine(present);
		});
	return {
		from: first.from,
		to: first.to,
		stepSec: first.stepSec,
		t: first.t,
		cpuPercent: column(
			(s) => s.cpuPercent,
			(v) => sum(v) / v.length,
		),
		memoryBytes: column((s) => s.memoryBytes, sum),
		memoryLimitBytes: column((s) => s.memoryLimitBytes, sum),
		diskBytes: column((s) => s.diskBytes, sum),
		netRxBytesPerSec: column((s) => s.netRxBytesPerSec, sum),
		netTxBytesPerSec: column((s) => s.netTxBytesPerSec, sum),
	};
}

/** The series of every node of the organization, combined. An organization without nodes gets an empty grid. */
export async function queryAllNodesSeries(
	db: Deps["db"],
	repo: ScopedRepo,
	range: ResolvedRange,
): Promise<Series> {
	const nodes = await repo.query(node, { orderBy: [node.createdAt], limit: MAX_AGGREGATED_NODES });
	const all = await Promise.all(nodes.map((n) => querySeries(db, repo, { nodeId: n.id }, range)));
	return all.length > 0 ? aggregateSeries(all) : emptySeries(range);
}

function emptySeries({ fromMs, toMs, stepSec }: ResolvedRange): Series {
	const startSec = Math.floor(fromMs / 1000 / stepSec) * stepSec;
	const count = Math.max(1, Math.ceil((toMs / 1000 - startSec) / stepSec));
	const blank = () => new Array<number | null>(count).fill(null);
	return {
		from: new Date(fromMs).toISOString(),
		to: new Date(toMs).toISOString(),
		stepSec,
		t: Array.from({ length: count }, (_, i) => (startSec + i * stepSec) * 1000),
		cpuPercent: blank(),
		memoryBytes: blank(),
		memoryLimitBytes: blank(),
		diskBytes: blank(),
		netRxBytesPerSec: blank(),
		netTxBytesPerSec: blank(),
	};
}

export type Threshold = {
	ruleId: string;
	name: string;
	cpuPercent: number | null;
	memoryPercent: number | null;
	diskPercent: number | null;
	minutes: number;
};

/** Limits of the enabled notification rules that watch node resources, for the markers on the charts. */
export async function queryThresholds(repo: ScopedRepo): Promise<Threshold[]> {
	const rules = await repo.query(notificationRule, {
		where: [eq(notificationRule.enabled, true)],
		orderBy: [notificationRule.name],
	});
	return rules.flatMap((r) =>
		r.thresholds && r.events.includes("node.resource_threshold")
			? [
					{
						ruleId: r.id,
						name: r.name,
						cpuPercent: r.thresholds.cpuPercent,
						memoryPercent: r.thresholds.memoryPercent,
						diskPercent: r.thresholds.diskPercent,
						minutes: r.thresholds.minutes,
					},
				]
			: [],
	);
}

export type ContainerRow = {
	serviceId: string;
	name: string;
	projectId: string;
	projectName: string;
	environmentName: string;
	nodeId: string;
	nodeName: string;
	/** Live phase reported by the node; null when the node is offline or has not reported it. */
	phase: WorkloadPhase | null;
	readyReplicas: number | null;
	desiredReplicas: number | null;
	/** Container restarts since the replicas were created; null when the runtime does not say. */
	restarts: number | null;
	cpuPercent: number | null;
	memoryBytes: number | null;
	/** What the service's memory limit adds up to over its replicas, in MiB. */
	memoryLimitMiB: number;
	netRxBytesPerSec: number | null;
	netTxBytesPerSec: number | null;
	sampledAt: string;
};

/**
 * The newest heartbeat sample of every service that reported in the last two minutes, with the rate of its
 * network counters over its two newest samples, and the live phase and restart count from the node.
 */
export async function queryContainers(
	db: Deps["db"],
	repo: ScopedRepo,
	nodeId: string | undefined,
	now: Date = new Date(),
): Promise<{ at: string; items: ContainerRow[] }> {
	const ranked = db
		.select({
			serviceId: metricSample.serviceId,
			nodeId: metricSample.nodeId,
			ts: metricSample.ts,
			cpu: metricSample.cpuPercent,
			mem: metricSample.memoryBytes,
			rx: metricSample.netRxBytes,
			tx: metricSample.netTxBytes,
			rn: sql<number>`row_number() over (partition by ${metricSample.serviceId} order by ${metricSample.ts} desc)`.as(
				"rn",
			),
		})
		.from(metricSample)
		.where(
			repo.where(
				metricSample,
				isNotNull(metricSample.serviceId),
				gte(metricSample.ts, new Date(now.getTime() - FRESH_MS)),
				nodeId === undefined ? undefined : eq(metricSample.nodeId, nodeId),
			),
		)
		.as("ranked");
	const samples = await db.select().from(ranked).where(lte(ranked.rn, 2));
	const byService = new Map<string, typeof samples>();
	for (const s of samples) {
		if (s.serviceId === null) continue;
		byService.set(s.serviceId, [...(byService.get(s.serviceId) ?? []), s]);
	}
	const ids = [...byService.keys()];
	if (ids.length === 0) return { at: now.toISOString(), items: [] };

	const names = await db
		.select({
			id: service.id,
			name: service.name,
			projectId: project.id,
			projectName: project.name,
			environmentName: environment.name,
			spec: service.spec,
		})
		.from(service)
		.innerJoin(environment, eq(environment.id, service.environmentId))
		.innerJoin(project, eq(project.id, environment.projectId))
		.where(repo.where(service, inArray(service.id, ids)));
	const nameOf = new Map(names.map((n) => [n.id, n]));
	const nodes = new Map((await repo.select(node)).map((n) => [n.id, n.name]));
	const hub = tryGetGatewayHub();

	const rate = (newer: number | null, older: number | null, seconds: number): number | null =>
		newer === null || older === null || newer < older || seconds <= 0
			? null
			: (newer - older) / seconds;

	const items = ids.flatMap((id): ContainerRow[] => {
		const meta = nameOf.get(id);
		const pair = byService.get(id)?.sort((a, b) => b.ts.getTime() - a.ts.getTime());
		const latest = pair?.[0];
		if (!meta || !latest) return [];
		const previous = pair?.[1];
		const seconds = previous ? (latest.ts.getTime() - previous.ts.getTime()) / 1000 : 0;
		const status = hub?.latestStatuses(latest.nodeId).find((s) => s.workloadId === id);
		return [
			{
				serviceId: id,
				name: meta.name,
				projectId: meta.projectId,
				projectName: meta.projectName,
				environmentName: meta.environmentName,
				nodeId: latest.nodeId,
				nodeName: nodes.get(latest.nodeId) ?? "",
				phase: status?.phase ?? null,
				readyReplicas: status?.readyReplicas ?? null,
				desiredReplicas: status?.desiredReplicas ?? null,
				restarts: status ? (status.restarts ?? 0) : null,
				cpuPercent: latest.cpu,
				memoryBytes: latest.mem,
				memoryLimitMiB: serviceMemoryMiB(meta.spec, "running"),
				netRxBytesPerSec: previous ? rate(latest.rx, previous.rx, seconds) : null,
				netTxBytesPerSec: previous ? rate(latest.tx, previous.tx, seconds) : null,
				sampledAt: latest.ts.toISOString(),
			},
		];
	});
	items.sort((a, b) => (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1));
	return { at: now.toISOString(), items: items.slice(0, MAX_CONTAINERS) };
}

export type NodeCapacity = MemoryCommitment & {
	nodeId: string;
	nodeName: string;
	/** The server's memory in MiB, or null when the agent has not reported it. */
	totalMiB: number | null;
	serviceCount: number;
};

/**
 * What each server's services are promised against the memory the server has. Limits are ceilings, not
 * reservations, so a server promised more than it has can still run until a busy moment makes the kernel kill
 * something.
 */
export async function queryCapacity(repo: ScopedRepo): Promise<{ items: NodeCapacity[] }> {
	const [nodes, services] = await Promise.all([repo.select(node), repo.select(service)]);
	const askedByNode = new Map<string, number[]>();
	for (const s of services) {
		if (s.nodeId === null) continue;
		const asked = serviceMemoryMiB(s.spec, s.desiredState);
		if (asked > 0) askedByNode.set(s.nodeId, [...(askedByNode.get(s.nodeId) ?? []), asked]);
	}
	const items = nodes.map((n): NodeCapacity => {
		const total = n.info.memoryMiB;
		const totalMiB = typeof total === "number" && total > 0 ? total : null;
		const asked = askedByNode.get(n.id) ?? [];
		return {
			nodeId: n.id,
			nodeName: n.name,
			totalMiB,
			serviceCount: asked.length,
			...memoryCommitment(totalMiB, asked),
		};
	});
	return { items };
}
