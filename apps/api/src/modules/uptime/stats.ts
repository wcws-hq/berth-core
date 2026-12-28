import { type DbOrTx, uptimeHourly, uptimeIncident, uptimeMaintenance } from "@wcws/db";
import { lt, sql } from "drizzle-orm";
import { addBuckets, type Bucket, EMPTY_BUCKET } from "./math";

const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
/** Raw answers are kept this long; the hourly rows carry the longer view. */
const RAW_RETENTION_DAYS = 7;
const HOURLY_RETENTION_DAYS = 400;
/** Windows this short are answered from the raw rows, which are complete for them. */
const RAW_WINDOW_MAX_MS = 6.5 * DAY_MS;
const PRUNE_CHUNK = 5_000;
const PRUNE_MAX_CHUNKS = 40;

const floorHour = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;
const startOfUtcDay = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;

const ts = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const idList = (ids: readonly string[]) =>
	sql.join(
		ids.map((id) => sql`${id}`),
		sql`, `,
	);

type BucketRow = { check_id: string; total: number; failed: number; maintenance: number };
type DayRow = BucketRow & { day: string };

const toBucket = (r: BucketRow): Bucket => ({
	total: r.total,
	failed: r.failed,
	maintenance: r.maintenance,
});

/** Answers per check since `sinceMs` (to now), leaving the choice of raw or hourly rows to the length of the window. */
export async function bucketsSince(
	db: DbOrTx,
	checkIds: readonly string[],
	sinceMs: number,
	nowMs: number,
): Promise<Map<string, Bucket>> {
	const out = new Map<string, Bucket>();
	if (checkIds.length === 0) return out;
	const useRawOnly = nowMs - sinceMs <= RAW_WINDOW_MAX_MS;
	const cutover = useRawOnly ? sinceMs : floorHour(nowMs) - HOUR_MS;
	const raw = await db.execute<BucketRow>(sql`
		select check_id, count(*)::int as total,
			(count(*) filter (where not ok and not maintenance))::int as failed,
			(count(*) filter (where maintenance))::int as maintenance
		from uptime_result
		where check_id in (${idList(checkIds)}) and at >= ${ts(Math.max(cutover, sinceMs))}
		group by check_id`);
	for (const r of raw) out.set(r.check_id, toBucket(r));
	if (useRawOnly) return out;
	const hourly = await db.execute<BucketRow>(sql`
		select check_id, sum(total)::int as total, sum(failed)::int as failed, sum(maintenance)::int as maintenance
		from uptime_hourly
		where check_id in (${idList(checkIds)}) and hour >= ${ts(Math.ceil(sinceMs / HOUR_MS) * HOUR_MS)} and hour < ${ts(cutover)}
		group by check_id`);
	for (const r of hourly) {
		out.set(r.check_id, addBuckets(out.get(r.check_id) ?? EMPTY_BUCKET, toBucket(r)));
	}
	return out;
}

/** One bucket per UTC day for the last `days` days (today included), oldest first, per check. */
export async function dailyBuckets(
	db: DbOrTx,
	checkIds: readonly string[],
	days: number,
	nowMs: number,
): Promise<{ days: string[]; byCheck: Map<string, Map<string, Bucket>> }> {
	const first = startOfUtcDay(nowMs) - (days - 1) * DAY_MS;
	const labels = Array.from({ length: days }, (_, i) =>
		new Date(first + i * DAY_MS).toISOString().slice(0, 10),
	);
	const byCheck = new Map<string, Map<string, Bucket>>();
	if (checkIds.length === 0) return { days: labels, byCheck };
	const cutover = floorHour(nowMs) - HOUR_MS;
	const rows = await db.execute<DayRow>(sql`
		select check_id, to_char(date_trunc('day', t at time zone 'UTC'), 'YYYY-MM-DD') as day,
			sum(total)::int as total, sum(failed)::int as failed, sum(maintenance)::int as maintenance
		from (
			select check_id, hour as t, total, failed, maintenance
			from uptime_hourly
			where check_id in (${idList(checkIds)}) and hour >= ${ts(first)} and hour < ${ts(cutover)}
			union all
			select check_id, at as t, 1 as total,
				(case when not ok and not maintenance then 1 else 0 end) as failed,
				(case when maintenance then 1 else 0 end) as maintenance
			from uptime_result
			where check_id in (${idList(checkIds)}) and at >= ${ts(Math.max(first, cutover))}
		) s
		group by check_id, day`);
	for (const r of rows) {
		const perDay = byCheck.get(r.check_id) ?? new Map<string, Bucket>();
		perDay.set(r.day, toBucket(r));
		byCheck.set(r.check_id, perDay);
	}
	return { days: labels, byCheck };
}

export type LatencyStats = { p50: number | null; p95: number | null };

/** Median and 95th percentile of good answers since `sinceMs`, per check, from the raw rows. */
export async function latencySince(
	db: DbOrTx,
	checkIds: readonly string[],
	sinceMs: number,
): Promise<Map<string, LatencyStats>> {
	const out = new Map<string, LatencyStats>();
	if (checkIds.length === 0) return out;
	const rows = await db.execute<{ check_id: string; p50: number | null; p95: number | null }>(sql`
		select check_id,
			(percentile_cont(0.5) within group (order by latency_ms))::int as p50,
			(percentile_cont(0.95) within group (order by latency_ms))::int as p95
		from uptime_result
		where check_id in (${idList(checkIds)}) and at >= ${ts(sinceMs)} and ok and not maintenance
		group by check_id`);
	for (const r of rows) out.set(r.check_id, { p50: r.p50, p95: r.p95 });
	return out;
}

export type Sample = { at: number; latencyMs: number; ok: boolean };

const SAMPLE_LOOKBACK_MS = 12 * HOUR_MS;

/** The newest `limit` answers of each check, oldest first, for the sparkline. */
export async function recentSamples(
	db: DbOrTx,
	checkIds: readonly string[],
	nowMs: number,
	limit: number,
): Promise<Map<string, Sample[]>> {
	const out = new Map<string, Sample[]>();
	if (checkIds.length === 0) return out;
	const rows = await db.execute<{
		check_id: string;
		at: Date;
		latency_ms: number;
		ok: boolean;
	}>(sql`
		select check_id, at, latency_ms, ok from (
			select check_id, at, latency_ms, ok,
				row_number() over (partition by check_id order by at desc) as rn
			from uptime_result
			where check_id in (${idList(checkIds)}) and at >= ${ts(nowMs - SAMPLE_LOOKBACK_MS)}
		) s where rn <= ${limit}
		order by check_id, at asc`);
	for (const r of rows) {
		const list = out.get(r.check_id) ?? [];
		list.push({ at: new Date(r.at).getTime(), latencyMs: r.latency_ms, ok: r.ok });
		out.set(r.check_id, list);
	}
	return out;
}

/**
 * Roll raw answers up into hourly rows. Recomputes the hours since a little before the newest hourly row (a rerun
 * is harmless: each hour is rebuilt from its raw rows), or the whole raw window when there is nothing yet.
 */
export async function aggregateHourly(db: DbOrTx, nowMs: number): Promise<void> {
	const newest = await db.execute<{ hour: Date | null }>(
		sql`select max(hour) as hour from uptime_hourly`,
	);
	const latest = newest[0]?.hour ? new Date(newest[0].hour).getTime() : null;
	const oldestRaw = nowMs - RAW_RETENTION_DAYS * DAY_MS;
	const from = Math.max(
		oldestRaw,
		latest === null ? oldestRaw : Math.min(latest, floorHour(nowMs) - 3 * HOUR_MS),
	);
	await db.execute(sql`
		insert into uptime_hourly (check_id, hour, total, failed, slow, maintenance, latency_p50_ms, latency_p95_ms)
		select check_id,
			(date_trunc('hour', at at time zone 'UTC') at time zone 'UTC') as hour,
			count(*)::int,
			(count(*) filter (where not ok and not maintenance))::int,
			(count(*) filter (where slow and not maintenance))::int,
			(count(*) filter (where maintenance))::int,
			coalesce((percentile_cont(0.5) within group (order by latency_ms) filter (where ok)), 0)::int,
			coalesce((percentile_cont(0.95) within group (order by latency_ms) filter (where ok)), 0)::int
		from uptime_result
		where at >= ${ts(floorHour(from))}
		group by check_id, (date_trunc('hour', at at time zone 'UTC') at time zone 'UTC')
		on conflict (check_id, hour) do update set
			total = excluded.total, failed = excluded.failed, slow = excluded.slow, maintenance = excluded.maintenance,
			latency_p50_ms = excluded.latency_p50_ms, latency_p95_ms = excluded.latency_p95_ms`);
}

export type PruneResult = {
	results: number;
	hourly: number;
	incidents: number;
	maintenance: number;
};

/** Delete what is past retention: raw answers (7 days), hourly rows, resolved incidents and ended windows (400 days). */
export async function pruneUptime(db: DbOrTx, nowMs: number): Promise<PruneResult> {
	const rawCutoff = new Date(nowMs - RAW_RETENTION_DAYS * DAY_MS);
	const longCutoff = new Date(nowMs - HOURLY_RETENTION_DAYS * DAY_MS);
	let results = 0;
	for (let i = 0; i < PRUNE_MAX_CHUNKS; i++) {
		const removed = await db.execute<{ id: number }>(sql`
			delete from uptime_result where id in (
				select id from uptime_result where at < ${rawCutoff.toISOString()}::timestamptz limit ${PRUNE_CHUNK}
			) returning id`);
		results += removed.length;
		if (removed.length < PRUNE_CHUNK) break;
	}
	const hourly = await db
		.delete(uptimeHourly)
		.where(lt(uptimeHourly.hour, longCutoff))
		.returning({ id: uptimeHourly.checkId });
	const incidents = await db
		.delete(uptimeIncident)
		.where(lt(uptimeIncident.resolvedAt, longCutoff))
		.returning({ id: uptimeIncident.id });
	const maintenance = await db
		.delete(uptimeMaintenance)
		.where(lt(uptimeMaintenance.endsAt, longCutoff))
		.returning({ id: uptimeMaintenance.id });
	return {
		results,
		hourly: hourly.length,
		incidents: incidents.length,
		maintenance: maintenance.length,
	};
}
