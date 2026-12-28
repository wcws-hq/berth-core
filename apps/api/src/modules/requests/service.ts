import { node, requestLog, requestMinute, type ScopedRepo, service } from "@wcws/db";
import { AppError, type StatusClass, statusClassOf } from "@wcws/shared";
import { and, desc, eq, gte, ilike, isNull, lt, max, sql } from "drizzle-orm";
import { z } from "zod";
import type { Deps } from "../../deps";
import { decodeCursor, encodeCursor } from "../../pagination";
import { found, iso } from "../../util";
import { tryGetGatewayHub } from "../gateway/hub";
import { resolveRange } from "../metrics/service";
import { deriveStatus } from "../node/service";
import { LATENCY_BUCKETS, quantileFromHistogram } from "./latency";

const MINUTE_SEC = 60;
const Id = z.string().min(1).max(64);

export const RangeInput = z.object({
	from: z.iso.datetime({ offset: true }).optional(),
	to: z.iso.datetime({ offset: true }).optional(),
	stepSec: z.number().int().min(60).max(86_400).optional(),
});

export const ScopeInput = z.object({ serviceId: Id.optional() });

export const RecentInput = z.object({
	serviceId: Id.optional(),
	/** Only requests no service of the organization claimed (probes, stale routes). */
	unrouted: z.boolean().optional(),
	nodeId: Id.optional(),
	statusClass: z.enum(["2xx", "3xx", "4xx", "5xx"]).optional(),
	/** Case-insensitive substring of the path. */
	path: z.string().trim().min(1).max(200).optional(),
	from: z.iso.datetime({ offset: true }).optional(),
	to: z.iso.datetime({ offset: true }).optional(),
	limit: z.number().int().min(1).max(200).default(50),
	cursor: z.string().max(256).optional(),
});

/** `%`, `_` and `\` in user text must match themselves in an ILIKE pattern. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, "\\$&");

async function requireService(repo: ScopedRepo, serviceId: string | undefined): Promise<void> {
	if (serviceId !== undefined)
		found(await repo.selectOne(service, eq(service.id, serviceId)), "Service");
}

/** The default window is the last hour, as for the other metrics; the grid is whole minutes. */
function resolveWindow(range: z.infer<typeof RangeInput>) {
	const r = resolveRange(range);
	const stepSec = Math.max(MINUTE_SEC, Math.ceil(r.stepSec / MINUTE_SEC) * MINUTE_SEC);
	return { fromMs: r.fromMs, toMs: r.toMs, stepSec };
}

export type RequestSeries = {
	from: string;
	to: string;
	stepSec: number;
	/** Bucket start times, epoch milliseconds. Every array below has the same length. */
	t: number[];
	requests: number[];
	status2xx: number[];
	status3xx: number[];
	status4xx: number[];
	status5xx: number[];
	/** 5xx per request in the bucket, 0 to 1; null without requests. */
	errorRate: Array<number | null>;
	p50Ms: Array<number | null>;
	p95Ms: Array<number | null>;
};

type HistogramRow = { bucket: number; hist: number[] };

/** Per bucket, the histograms of its minutes added up. */
async function histogramsByBucket(
	db: Deps["db"],
	orgId: string,
	serviceId: string | undefined,
	fromMs: number,
	toMs: number,
	stepSec: number,
): Promise<HistogramRow[]> {
	const rows = await db.execute<{ bucket: number; hist: number[] }>(sql`
		select bucket, array_agg(total order by idx) as hist
		from (
			select floor(extract(epoch from m.minute) / ${stepSec}::float8) * ${stepSec}::float8 as bucket,
				u.idx as idx,
				sum(u.v)::int as total
			from request_minute m
			cross join lateral unnest(m.latency_hist) with ordinality as u(v, idx)
			where m.organization_id = ${orgId}
				and m.minute >= ${new Date(fromMs).toISOString()}::timestamptz and m.minute < ${new Date(toMs).toISOString()}::timestamptz
				${serviceId === undefined ? sql`` : sql`and m.service_id = ${serviceId}`}
			group by 1, 2
		) per_index
		group by bucket
		order by bucket
	`);
	return rows.map((r) => ({ bucket: Number(r.bucket), hist: r.hist.map(Number) }));
}

export async function querySeries(
	db: Deps["db"],
	repo: ScopedRepo,
	serviceId: string | undefined,
	range: z.infer<typeof RangeInput>,
): Promise<RequestSeries> {
	await requireService(repo, serviceId);
	const { fromMs, toMs, stepSec } = resolveWindow(range);
	const step = sql`${stepSec}::float8`;
	const bucket = sql<number>`(floor(extract(epoch from ${requestMinute.minute}) / ${step}) * ${step})::float8`;
	const counters = await db
		.select({
			bucket,
			total: sql<number>`sum(${requestMinute.total})::int`,
			s2: sql<number>`sum(${requestMinute.status2xx})::int`,
			s3: sql<number>`sum(${requestMinute.status3xx})::int`,
			s4: sql<number>`sum(${requestMinute.status4xx})::int`,
			s5: sql<number>`sum(${requestMinute.status5xx})::int`,
		})
		.from(requestMinute)
		.where(
			repo.where(
				requestMinute,
				serviceId === undefined ? undefined : eq(requestMinute.serviceId, serviceId),
				gte(requestMinute.minute, new Date(fromMs)),
				lt(requestMinute.minute, new Date(toMs)),
			),
		)
		.groupBy(sql`1`)
		.orderBy(sql`1`);
	const histograms = await histogramsByBucket(
		db,
		repo.organizationId,
		serviceId,
		fromMs,
		toMs,
		stepSec,
	);

	const startSec = Math.floor(fromMs / 1000 / stepSec) * stepSec;
	const count = Math.max(1, Math.ceil((toMs / 1000 - startSec) / stepSec));
	const zeros = () => new Array<number>(count).fill(0);
	const nulls = () => new Array<number | null>(count).fill(null);
	const out: RequestSeries = {
		from: new Date(fromMs).toISOString(),
		to: new Date(toMs).toISOString(),
		stepSec,
		t: Array.from({ length: count }, (_, i) => (startSec + i * stepSec) * 1000),
		requests: zeros(),
		status2xx: zeros(),
		status3xx: zeros(),
		status4xx: zeros(),
		status5xx: zeros(),
		errorRate: nulls(),
		p50Ms: nulls(),
		p95Ms: nulls(),
	};
	const slot = (b: number): number | null => {
		const i = Math.round((b - startSec) / stepSec);
		return i < 0 || i >= count ? null : i;
	};
	for (const r of counters) {
		const i = slot(r.bucket);
		if (i === null) continue;
		out.requests[i] = r.total;
		out.status2xx[i] = r.s2;
		out.status3xx[i] = r.s3;
		out.status4xx[i] = r.s4;
		out.status5xx[i] = r.s5;
		out.errorRate[i] = r.total > 0 ? r.s5 / r.total : null;
	}
	for (const r of histograms) {
		const i = slot(r.bucket);
		if (i === null || r.hist.length !== LATENCY_BUCKETS) continue;
		out.p50Ms[i] = quantileFromHistogram(r.hist, 0.5);
		out.p95Ms[i] = quantileFromHistogram(r.hist, 0.95);
	}
	return out;
}

export type RequestSummary = {
	from: string;
	to: string;
	total: number;
	status2xx: number;
	status3xx: number;
	status4xx: number;
	status5xx: number;
	/** 5xx per request, 0 to 1; null without requests. */
	errorRate: number | null;
	p50Ms: number | null;
	p95Ms: number | null;
	avgMs: number | null;
	bytes: number;
	requestsPerMinute: number;
	/** Busiest services of the window, only when the summary is not already for one service. */
	topServices: Array<{ serviceId: string; name: string; total: number; errorRate: number | null }>;
	/** Where logs come from: one entry per node of the organization. */
	sources: Array<{
		nodeId: string;
		name: string;
		runtime: string;
		status: string;
		lastRequestAt: string | null;
	}>;
};

export async function querySummary(
	db: Deps["db"],
	repo: ScopedRepo,
	serviceId: string | undefined,
	range: z.infer<typeof RangeInput>,
): Promise<RequestSummary> {
	await requireService(repo, serviceId);
	const { fromMs, toMs } = resolveWindow(range);
	const where = repo.where(
		requestMinute,
		serviceId === undefined ? undefined : eq(requestMinute.serviceId, serviceId),
		gte(requestMinute.minute, new Date(fromMs)),
		lt(requestMinute.minute, new Date(toMs)),
	);
	const [totals] = await db
		.select({
			total: sql<number>`coalesce(sum(${requestMinute.total}), 0)::int`,
			s2: sql<number>`coalesce(sum(${requestMinute.status2xx}), 0)::int`,
			s3: sql<number>`coalesce(sum(${requestMinute.status3xx}), 0)::int`,
			s4: sql<number>`coalesce(sum(${requestMinute.status4xx}), 0)::int`,
			s5: sql<number>`coalesce(sum(${requestMinute.status5xx}), 0)::int`,
			bytes: sql<number>`coalesce(sum(${requestMinute.bytes}), 0)::float8`,
			durationSum: sql<number>`coalesce(sum(${requestMinute.durationSumMs}), 0)::float8`,
		})
		.from(requestMinute)
		.where(where);
	const t = totals ?? { total: 0, s2: 0, s3: 0, s4: 0, s5: 0, bytes: 0, durationSum: 0 };
	const hist = (
		await histogramsByBucket(db, repo.organizationId, serviceId, fromMs, toMs, 86_400 * 366)
	)
		.map((r) => r.hist)
		.filter((h) => h.length === LATENCY_BUCKETS)
		.reduce<number[]>(
			(acc, h) => acc.map((v, i) => v + (h[i] ?? 0)),
			new Array<number>(LATENCY_BUCKETS).fill(0),
		);

	const top =
		serviceId === undefined
			? await db
					.select({
						serviceId: requestMinute.serviceId,
						name: service.name,
						total: sql<number>`sum(${requestMinute.total})::int`,
						s5: sql<number>`sum(${requestMinute.status5xx})::int`,
					})
					.from(requestMinute)
					.innerJoin(service, eq(service.id, requestMinute.serviceId))
					.where(where)
					.groupBy(requestMinute.serviceId, service.name)
					.orderBy(sql`sum(${requestMinute.total}) desc`)
					.limit(5)
			: [];

	const nodes = await repo.query(node, { orderBy: [node.name] });
	const last = await db
		.select({ nodeId: requestLog.nodeId, at: max(requestLog.ts) })
		.from(requestLog)
		.where(repo.where(requestLog))
		.groupBy(requestLog.nodeId);
	const lastByNode = new Map(last.map((r) => [r.nodeId, r.at]));
	const hub = tryGetGatewayHub();

	const minutes = Math.max(1, (toMs - fromMs) / 60_000);
	return {
		from: new Date(fromMs).toISOString(),
		to: new Date(toMs).toISOString(),
		total: t.total,
		status2xx: t.s2,
		status3xx: t.s3,
		status4xx: t.s4,
		status5xx: t.s5,
		errorRate: t.total > 0 ? t.s5 / t.total : null,
		p50Ms: quantileFromHistogram(hist, 0.5),
		p95Ms: quantileFromHistogram(hist, 0.95),
		avgMs: t.total > 0 ? t.durationSum / t.total : null,
		bytes: t.bytes,
		requestsPerMinute: t.total / minutes,
		topServices: top.map((r) => ({
			serviceId: r.serviceId,
			name: r.name,
			total: r.total,
			errorRate: r.total > 0 ? r.s5 / r.total : null,
		})),
		sources: nodes.map((n) => ({
			nodeId: n.id,
			name: n.name,
			runtime: n.runtime,
			status: deriveStatus(n, hub?.isOnline(n.id) ?? false),
			lastRequestAt: lastByNode.get(n.id) ? iso(lastByNode.get(n.id) as Date) : null,
		})),
	};
}

export type RecentRequest = {
	id: number;
	ts: string;
	serviceId: string | null;
	serviceName: string | null;
	nodeId: string;
	host: string;
	method: string;
	path: string;
	status: number;
	statusClass: StatusClass | null;
	durationMs: number;
	bytes: number;
	clientIp: string;
};

const statusRange: Record<StatusClass, [number, number]> = {
	"2xx": [200, 300],
	"3xx": [300, 400],
	"4xx": [400, 500],
	"5xx": [500, 600],
};

/** Newest first; the cursor is the id of the last row of the previous page. */
export async function listRecent(
	db: Deps["db"],
	repo: ScopedRepo,
	input: z.infer<typeof RecentInput>,
): Promise<{ items: RecentRequest[]; nextCursor: string | null }> {
	await requireService(repo, input.serviceId);
	if (input.serviceId !== undefined && input.unrouted) {
		throw new AppError("BAD_REQUEST", "Choose a service or unrouted requests, not both.");
	}
	if (input.nodeId !== undefined)
		found(await repo.selectOne(node, eq(node.id, input.nodeId)), "Node");
	const cursor = input.cursor === undefined ? undefined : Number(decodeCursor(input.cursor).id);
	if (cursor !== undefined && !Number.isSafeInteger(cursor)) {
		throw new AppError("BAD_REQUEST", "Invalid pagination cursor");
	}
	const [low, high] = input.statusClass ? statusRange[input.statusClass] : [undefined, undefined];
	const rows = await db
		.select({
			id: requestLog.id,
			ts: requestLog.ts,
			serviceId: requestLog.serviceId,
			serviceName: service.name,
			nodeId: requestLog.nodeId,
			host: requestLog.host,
			method: requestLog.method,
			path: requestLog.path,
			status: requestLog.status,
			durationMs: requestLog.durationMs,
			bytes: requestLog.bytes,
			clientIp: requestLog.clientIp,
		})
		.from(requestLog)
		.leftJoin(
			service,
			and(eq(service.id, requestLog.serviceId), eq(service.organizationId, repo.organizationId)),
		)
		.where(
			repo.where(
				requestLog,
				input.serviceId === undefined ? undefined : eq(requestLog.serviceId, input.serviceId),
				input.unrouted ? isNull(requestLog.serviceId) : undefined,
				input.nodeId === undefined ? undefined : eq(requestLog.nodeId, input.nodeId),
				low === undefined || high === undefined
					? undefined
					: and(gte(requestLog.status, low), lt(requestLog.status, high)),
				input.path === undefined
					? undefined
					: ilike(requestLog.path, `%${escapeLike(input.path)}%`),
				input.from === undefined ? undefined : gte(requestLog.ts, new Date(input.from)),
				input.to === undefined ? undefined : lt(requestLog.ts, new Date(input.to)),
				cursor === undefined ? undefined : lt(requestLog.id, cursor),
			),
		)
		.orderBy(desc(requestLog.id))
		.limit(input.limit + 1);
	const items = rows.slice(0, input.limit).map(
		(r): RecentRequest => ({
			id: r.id,
			ts: iso(r.ts),
			serviceId: r.serviceId,
			serviceName: r.serviceName,
			nodeId: r.nodeId,
			host: r.host,
			method: r.method,
			path: r.path,
			status: r.status,
			statusClass: statusClassOf(r.status),
			durationMs: r.durationMs,
			bytes: r.bytes,
			clientIp: r.clientIp,
		}),
	);
	const last = items[items.length - 1];
	return {
		items,
		nextCursor: rows.length > input.limit && last ? encodeCursor("", last.id) : null,
	};
}
