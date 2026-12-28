import {
	type Database,
	environment,
	organization,
	project,
	requestLog,
	requestMinute,
	service,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { type AccessRecord, statusClassOf } from "@wcws/shared";
import { and, eq, lt, lte, sql } from "drizzle-orm";
import { emptyHistogram, latencyBucket } from "./latency";
import { attribute, buildRouteIndex, type RouteIndex } from "./routes";

const log = getLogger("requests");

const MINUTE_MS = 60_000;
const INSERT_CHUNK = 500;
/** A node's clock cannot place a request further in the future than this, or further back than `MAX_PAST_MS`. */
const MAX_FUTURE_MS = 5_000;
const MAX_PAST_MS = 3_600_000;

export type RequestIngestOptions = {
	flushMs?: number;
	/** Records held in memory; the oldest are dropped beyond this (database trouble must not grow memory). */
	maxBuffered?: number;
	/** Sustained records per second accepted from one node; the agent's own limit is lower, this is the backstop. */
	nodeRatePerSecond?: number;
	nodeBurst?: number;
	/** How long the routes of a node are cached. */
	routeTtlMs?: number;
	now?: () => number;
};

type Buffered = { nodeId: string; organizationId: string; ts: number; record: AccessRecord };

type Bucket = { tokens: number; at: number };

type MinuteAgg = {
	organizationId: string;
	serviceId: string;
	minute: Date;
	total: number;
	status2xx: number;
	status3xx: number;
	status4xx: number;
	status5xx: number;
	bytes: number;
	durationSumMs: number;
	latencyHist: number[];
};

/**
 * Batches the agents' `access.log` records into `request_log` (a bounded ring of recent requests) and
 * `request_minute` (per service and minute aggregates). Records are attributed to a service by the control plane,
 * from the names the proxy logged and the domains of the services of the sender's organization that are placed
 * on the sender's node: a node cannot attribute traffic to another tenant's service, and anything it cannot match
 * is stored unattributed under its own organization. The node's clock is not trusted for anything beyond the
 * request's start time, which is clamped into a window around now.
 */
export class RequestIngestor {
	private buffer: Buffered[] = [];
	private timer: NodeJS.Timeout | undefined;
	private flushing: Promise<void> = Promise.resolve();
	private readonly buckets = new Map<string, Bucket>();
	private readonly routes = new Map<string, { index: RouteIndex; at: number }>();
	private readonly flushMs: number;
	private readonly maxBuffered: number;
	private readonly rate: number;
	private readonly burst: number;
	private readonly routeTtlMs: number;
	private readonly now: () => number;
	private overflowWarned = false;

	constructor(
		private readonly db: Database,
		opts: RequestIngestOptions = {},
	) {
		this.flushMs = opts.flushMs ?? 2_000;
		this.maxBuffered = opts.maxBuffered ?? 20_000;
		this.rate = opts.nodeRatePerSecond ?? 500;
		this.burst = opts.nodeBurst ?? 2_000;
		this.routeTtlMs = opts.routeTtlMs ?? 30_000;
		this.now = opts.now ?? Date.now;
	}

	start(): void {
		this.timer ??= setInterval(() => void this.flush(), this.flushMs);
		this.timer.unref();
	}

	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.flush();
	}

	/**
	 * Queue a batch from one node. Returns how many records were accepted; the rest went over the node's rate
	 * limit. The records already passed the protocol schema, which is the size and shape validation.
	 */
	record(node: { id: string; organizationId: string }, records: readonly AccessRecord[]): number {
		const now = this.now();
		const bucket = this.buckets.get(node.id) ?? { tokens: this.burst, at: now };
		bucket.tokens = Math.min(
			this.burst,
			bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * this.rate,
		);
		bucket.at = now;
		this.buckets.set(node.id, bucket);
		let accepted = 0;
		for (const record of records) {
			if (bucket.tokens < 1) break;
			bucket.tokens--;
			const ts = record.ts > now + MAX_FUTURE_MS || record.ts < now - MAX_PAST_MS ? now : record.ts;
			this.push({ nodeId: node.id, organizationId: node.organizationId, ts, record });
			accepted++;
		}
		return accepted;
	}

	/** Write everything buffered so far. Calls are serialised; failures are logged and the batch is dropped. */
	flush(): Promise<void> {
		this.flushing = this.flushing.then(() => this.writeBatch());
		return this.flushing;
	}

	private push(row: Buffered): void {
		this.buffer.push(row);
		if (this.buffer.length > this.maxBuffered) {
			this.buffer.splice(0, this.buffer.length - this.maxBuffered);
			if (!this.overflowWarned) {
				this.overflowWarned = true;
				log.warn(
					{ maxBuffered: this.maxBuffered },
					"request buffer full, dropping the oldest records",
				);
			}
		}
	}

	private async routeIndex(organizationId: string, nodeId: string): Promise<RouteIndex> {
		const cached = this.routes.get(nodeId);
		const now = this.now();
		if (cached && now - cached.at < this.routeTtlMs) return cached.index;
		const [org] = await this.db
			.select({ slug: organization.slug })
			.from(organization)
			.where(eq(organization.id, organizationId))
			.limit(1);
		const rows = await this.db
			.select({
				id: service.id,
				name: service.name,
				spec: service.spec,
				environmentSlug: environment.slug,
				projectSlug: project.slug,
			})
			.from(service)
			.innerJoin(environment, eq(environment.id, service.environmentId))
			.innerJoin(project, eq(project.id, environment.projectId))
			.where(and(eq(service.organizationId, organizationId), eq(service.nodeId, nodeId)));
		const index = buildRouteIndex(
			org
				? rows.map((r) => ({
						id: r.id,
						name: r.name,
						orgSlug: org.slug,
						projectSlug: r.projectSlug,
						environmentSlug: r.environmentSlug,
						domains: r.spec.domains,
					}))
				: [],
		);
		this.routes.set(nodeId, { index, at: now });
		return index;
	}

	private async writeBatch(): Promise<void> {
		const batch = this.buffer;
		if (batch.length === 0) return;
		this.buffer = [];
		try {
			const indexes = new Map<string, RouteIndex>();
			const logs: Array<typeof requestLog.$inferInsert> = [];
			const minutes = new Map<string, MinuteAgg>();
			for (const { nodeId, organizationId, ts, record } of batch) {
				let index = indexes.get(nodeId);
				if (!index) {
					index = await this.routeIndex(organizationId, nodeId);
					indexes.set(nodeId, index);
				}
				const { serviceId, variant, revision } = attribute(index, record);
				logs.push({
					organizationId,
					nodeId,
					serviceId,
					ts: new Date(ts),
					host: record.host,
					method: record.method.toUpperCase(),
					path: record.path,
					status: record.status,
					durationMs: record.durationMs,
					bytes: record.bytes,
					clientIp: record.clientIp,
					router: record.router,
					variant,
					revision,
				});
				const cls = statusClassOf(record.status);
				if (serviceId === null || cls === null) continue;
				const minute = Math.floor(ts / MINUTE_MS) * MINUTE_MS;
				const key = `${serviceId}:${minute}`;
				const row: MinuteAgg = minutes.get(key) ?? {
					organizationId,
					serviceId,
					minute: new Date(minute),
					total: 0,
					status2xx: 0,
					status3xx: 0,
					status4xx: 0,
					status5xx: 0,
					bytes: 0,
					durationSumMs: 0,
					latencyHist: emptyHistogram(),
				};
				row.total++;
				if (cls === "2xx") row.status2xx++;
				else if (cls === "3xx") row.status3xx++;
				else if (cls === "4xx") row.status4xx++;
				else row.status5xx++;
				row.bytes += record.bytes;
				row.durationSumMs += Math.round(record.durationMs);
				const hist = row.latencyHist;
				const bucket = latencyBucket(record.durationMs);
				hist[bucket] = (hist[bucket] ?? 0) + 1;
				minutes.set(key, row);
			}
			for (let i = 0; i < logs.length; i += INSERT_CHUNK) {
				await this.db.insert(requestLog).values(logs.slice(i, i + INSERT_CHUNK));
			}
			const rows = [...minutes.values()];
			for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
				await this.upsertMinutes(rows.slice(i, i + INSERT_CHUNK));
			}
		} catch (err) {
			// Typically a node or service deleted while its records were buffered; the batch is not worth retrying.
			log.error({ err, dropped: batch.length }, "writing request records failed");
		}
	}

	private async upsertMinutes(rows: MinuteAgg[]): Promise<void> {
		await this.db
			.insert(requestMinute)
			.values(rows)
			.onConflictDoUpdate({
				target: [requestMinute.serviceId, requestMinute.minute],
				set: {
					total: sql`${requestMinute.total} + excluded.total`,
					status2xx: sql`${requestMinute.status2xx} + excluded.status_2xx`,
					status3xx: sql`${requestMinute.status3xx} + excluded.status_3xx`,
					status4xx: sql`${requestMinute.status4xx} + excluded.status_4xx`,
					status5xx: sql`${requestMinute.status5xx} + excluded.status_5xx`,
					bytes: sql`${requestMinute.bytes} + excluded.bytes`,
					durationSumMs: sql`${requestMinute.durationSumMs} + excluded.duration_sum_ms`,
					latencyHist: sql`array(select a + b from unnest(${requestMinute.latencyHist}, excluded.latency_hist) as t(a, b))`,
				},
				// A row of another organization is never touched, whatever the service id says.
				setWhere: eq(requestMinute.organizationId, sql`excluded.organization_id`),
			});
	}
}

export type RetentionOptions = {
	/** Aggregates are kept this long. */
	aggregateDays: number;
	/** The ring keeps at most this many rows per organization, newest first. */
	maxRowsPerOrg: number;
	/** And nothing older than this many days, whatever the cap says. */
	logDays: number;
};

const DEFAULT_RETENTION: RetentionOptions = {
	aggregateDays: 7,
	maxRowsPerOrg: 20_000,
	logDays: 7,
};

/** Remove aggregates past their retention and trim the ring of recent requests. Returns the rows removed. */
export async function pruneRequests(
	db: Database,
	opts: RetentionOptions = DEFAULT_RETENTION,
	now: Date = new Date(),
): Promise<{ minutes: number; logs: number }> {
	const minutes = await db
		.delete(requestMinute)
		.where(lt(requestMinute.minute, new Date(now.getTime() - opts.aggregateDays * 86_400_000)))
		.returning({ id: requestMinute.serviceId });
	const old = await db
		.delete(requestLog)
		.where(lt(requestLog.ts, new Date(now.getTime() - opts.logDays * 86_400_000)))
		.returning({ id: requestLog.id });
	// Per organization: everything below the id of the Nth newest row goes. The scan is bounded by the cap.
	const over = await db
		.select({ organizationId: requestLog.organizationId })
		.from(requestLog)
		.groupBy(requestLog.organizationId)
		.having(sql`count(*) > ${opts.maxRowsPerOrg}`);
	let capped = 0;
	for (const { organizationId } of over) {
		const [edge] = await db
			.select({ id: requestLog.id })
			.from(requestLog)
			.where(eq(requestLog.organizationId, organizationId))
			.orderBy(sql`${requestLog.id} desc`)
			.offset(opts.maxRowsPerOrg)
			.limit(1);
		if (!edge) continue;
		const removed = await db
			.delete(requestLog)
			.where(and(eq(requestLog.organizationId, organizationId), lte(requestLog.id, edge.id)))
			.returning({ id: requestLog.id });
		capped += removed.length;
	}
	return { minutes: minutes.length, logs: old.length + capped };
}

/** Minute job: trims the ring and the aggregates. Returns a stop function. */
export function startRequestsRetention(
	db: Database,
	opts: RetentionOptions = DEFAULT_RETENTION,
): () => void {
	const run = () =>
		pruneRequests(db, opts).then(
			(n) => n.minutes + n.logs > 0 && log.info({ ...n }, "pruned old request records"),
			(err: unknown) => log.error({ err }, "request retention failed"),
		);
	void run();
	const timer = setInterval(() => void run(), MINUTE_MS);
	timer.unref();
	return () => clearInterval(timer);
}
