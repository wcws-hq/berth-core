import type { PublicState } from "@wcws/shared";

/** Counts over some period. `failed` excludes answers taken during maintenance, which are counted separately. */
export type Bucket = { total: number; failed: number; maintenance: number };

export const EMPTY_BUCKET: Bucket = { total: 0, failed: 0, maintenance: 0 };

export function addBuckets(a: Bucket, b: Bucket): Bucket {
	return {
		total: a.total + b.total,
		failed: a.failed + b.failed,
		maintenance: a.maintenance + b.maintenance,
	};
}

/**
 * Share of answers that were good, as a percentage with three decimals, leaving maintenance out of both sides.
 * Null when nothing counts (no answers, or only maintenance), so a page can say "no data" instead of 100.
 */
export function uptimePercent(b: Bucket): number | null {
	const counted = b.total - b.maintenance;
	if (counted <= 0) return null;
	const good = Math.max(0, counted - b.failed);
	return Math.round((good / counted) * 100_000) / 1000;
}

/** How a day looks on the 90-day bar. */
export function dayState(b: Bucket): PublicState {
	const counted = b.total - b.maintenance;
	if (b.total === 0) return "unknown";
	if (counted <= 0) return "maintenance";
	if (b.failed === 0) return "operational";
	const pct = uptimePercent(b) ?? 0;
	return pct >= 99 ? "degraded" : "outage";
}

/** Nearest-rank percentile (`p` from 0 to 100) of unsorted numbers; null for none. */
export function percentile(values: readonly number[], p: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((x, y) => x - y);
	const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
	return sorted[rank - 1] ?? null;
}

/** The worst of several states, for a component made of several checks. Outage beats degraded beats maintenance. */
const SEVERITY: Record<PublicState, number> = {
	unknown: 0,
	operational: 1,
	maintenance: 2,
	degraded: 3,
	outage: 4,
};

export function worstState(states: readonly PublicState[]): PublicState {
	let worst: PublicState = "unknown";
	for (const s of states) if (SEVERITY[s] > SEVERITY[worst]) worst = s;
	return worst;
}
