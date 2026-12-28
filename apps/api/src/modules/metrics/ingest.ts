import { type Database, metricSample, service } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import type { AgentHeartbeat } from "@wcws/shared";
import { inArray, lt } from "drizzle-orm";

const log = getLogger("metrics");

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const INSERT_CHUNK = 1000;
const RETENTION_CHUNK = 5000;

export type IngestOptions = {
	flushMs?: number;
	/** Rows held in memory; the oldest are dropped beyond this (database trouble must not grow memory). */
	maxBuffered?: number;
};

type Sample = typeof metricSample.$inferInsert;
/** A workload sample waits for the flush to confirm that the workload id is a service of the node's organization. */
type Buffered = { sample: Sample; workloadId: string | null };

/**
 * Batches heartbeat samples into `metric_sample`. The agent's clock is not trusted: samples are
 * stamped with the time the control plane received them. Workload ids that are not services of the
 * node's organization (stale or foreign) are dropped at flush time.
 */
export class MetricsIngestor {
	private buffer: Buffered[] = [];
	private timer: NodeJS.Timeout | undefined;
	private flushing: Promise<void> = Promise.resolve();
	private readonly flushMs: number;
	private readonly maxBuffered: number;
	private overflowWarned = false;

	constructor(
		private readonly db: Database,
		opts: IngestOptions = {},
	) {
		this.flushMs = opts.flushMs ?? 5_000;
		this.maxBuffered = opts.maxBuffered ?? 20_000;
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

	record(
		target: { id: string; organizationId: string },
		hb: AgentHeartbeat,
		now: Date = new Date(),
	): void {
		const base = { organizationId: target.organizationId, nodeId: target.id, ts: now };
		this.push({
			workloadId: null,
			sample: {
				...base,
				serviceId: null,
				cpuPercent: hb.node.cpuPercent,
				memoryBytes: Math.round(hb.node.memoryUsedMiB * MIB),
				memoryLimitBytes: Math.round(hb.node.memoryTotalMiB * MIB),
				diskBytes: hb.node.diskUsedGiB === undefined ? null : Math.round(hb.node.diskUsedGiB * GIB),
				netRxBytes: hb.node.netRxBytes === undefined ? null : Math.round(hb.node.netRxBytes),
				netTxBytes: hb.node.netTxBytes === undefined ? null : Math.round(hb.node.netTxBytes),
			},
		});
		for (const w of hb.workloads) {
			this.push({
				workloadId: w.workloadId,
				sample: {
					...base,
					serviceId: null,
					cpuPercent: w.cpuPercent,
					memoryBytes: Math.round(w.memoryMiB * MIB),
					netRxBytes: Math.round(w.netRxBytes),
					netTxBytes: Math.round(w.netTxBytes),
				},
			});
		}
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
					"metric buffer full, dropping the oldest samples",
				);
			}
		}
	}

	private async writeBatch(): Promise<void> {
		const batch = this.buffer;
		if (batch.length === 0) return;
		this.buffer = [];
		try {
			const ids = [...new Set(batch.flatMap((b) => (b.workloadId ? [b.workloadId] : [])))];
			const owners = new Map<string, { organizationId: string; nodeId: string | null }>();
			if (ids.length > 0) {
				const rows = await this.db
					.select({
						id: service.id,
						organizationId: service.organizationId,
						nodeId: service.nodeId,
					})
					.from(service)
					.where(inArray(service.id, ids));
				for (const r of rows) owners.set(r.id, r);
			}
			const rows = batch.flatMap(({ sample, workloadId }): Sample[] => {
				if (workloadId === null) return [sample];
				const owner = owners.get(workloadId);
				return owner?.organizationId === sample.organizationId && owner.nodeId === sample.nodeId
					? [{ ...sample, serviceId: workloadId }]
					: [];
			});
			for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
				await this.db.insert(metricSample).values(rows.slice(i, i + INSERT_CHUNK));
			}
		} catch (err) {
			// Typically a node deleted while its samples were buffered; the batch is not worth retrying.
			log.error({ err, dropped: batch.length }, "writing metric samples failed");
		}
	}
}

/** Delete samples older than `retentionHours`, in chunks so a large backlog never holds a long lock. */
export async function pruneMetrics(
	db: Database,
	retentionHours: number,
	now: Date = new Date(),
): Promise<number> {
	const cutoff = new Date(now.getTime() - retentionHours * 3_600_000);
	let removed = 0;
	for (;;) {
		const ids = await db
			.select({ id: metricSample.id })
			.from(metricSample)
			.where(lt(metricSample.ts, cutoff))
			.limit(RETENTION_CHUNK);
		if (ids.length === 0) return removed;
		await db.delete(metricSample).where(
			inArray(
				metricSample.id,
				ids.map((r) => r.id),
			),
		);
		removed += ids.length;
	}
}

/** Hourly retention job. Returns a stop function. */
export function startRetention(db: Database, retentionHours: number): () => void {
	const run = () =>
		pruneMetrics(db, retentionHours).then(
			(n) => n > 0 && log.info({ removed: n, retentionHours }, "pruned old metric samples"),
			(err: unknown) => log.error({ err }, "metric retention failed"),
		);
	void run();
	const timer = setInterval(() => void run(), 3_600_000);
	timer.unref();
	return () => clearInterval(timer);
}
