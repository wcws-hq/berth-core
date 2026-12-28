import type { Database } from "@wcws/db";
import { revisionTag } from "@wcws/runtime";
import type { SloSample } from "@wcws/shared";
import { sql } from "drizzle-orm";

/** One measurement window of a stepped canary: both legs, the same service, the same time range. */
type CanaryWindow = {
	organizationId: string;
	serviceId: string;
	/** Revision id of the canary; its legs are recognised by the revision tag in the backend name. */
	canaryRevisionId: string;
	fromMs: number;
	toMs: number;
};

export type CanaryWindowStats = { canary: SloSample; stable: SloSample };

/** Where the decision loop gets its numbers. The default reads `request_log`; tests substitute a script. */
export type CanaryStatsSource = (window: CanaryWindow) => Promise<CanaryWindowStats>;

const EMPTY: SloSample = { requests: 0, errors: 0, p95Ms: null };

/**
 * Canary and stable requests of a service in `[fromMs, toMs)`, from the proxy access records the agents
 * delivered. A request counts when its status is 200 to 599 (1xx is never counted, as everywhere else); 5xx is
 * an error; p95 is the exact 95th percentile of the window's durations, not a histogram bucket.
 *
 * The canary side is the leg of the canary revision. The stable side is everything else the service answered in
 * the window, except legs of other canary revisions (an earlier, aborted canary): a Kubernetes stable
 * Service has no leg suffix, so "not the canary" is the only definition that works on both drivers.
 * Scoped by organization and service; the window is bounded by the log's own retention.
 */
export const queryCanaryWindow: (db: Database) => CanaryStatsSource =
	(db) =>
	async ({ organizationId, serviceId, canaryRevisionId, fromMs, toMs }) => {
		const tag = revisionTag(canaryRevisionId);
		const rows = await db.execute<{
			is_canary: boolean;
			requests: number;
			errors: number;
			p95: number | null;
		}>(sql`
			select
				coalesce(variant = 'canary', false) as is_canary,
				count(*)::int as requests,
				(count(*) filter (where status >= 500))::int as errors,
				percentile_disc(0.95) within group (order by duration_ms)::float8 as p95
			from request_log
			where organization_id = ${organizationId}
				and service_id = ${serviceId}
				and ts >= ${new Date(fromMs).toISOString()}::timestamptz
				and ts < ${new Date(toMs).toISOString()}::timestamptz
				and status >= 200 and status < 600
				and (variant is distinct from 'canary' or revision = ${tag})
			group by 1
		`);
		let canary = EMPTY;
		let stable = EMPTY;
		for (const r of rows) {
			const sample: SloSample = {
				requests: Number(r.requests),
				errors: Number(r.errors),
				p95Ms: r.p95 === null ? null : Number(r.p95),
			};
			if (r.is_canary) canary = sample;
			else stable = sample;
		}
		return { canary, stable };
	};
