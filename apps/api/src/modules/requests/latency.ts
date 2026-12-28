/**
 * Upper bounds, in milliseconds, of the latency histogram kept per service and minute. One more bucket after the
 * last bound holds everything slower. Fixed bounds are what make histograms of different minutes and different
 * batches addable, which percentiles are not.
 */
export const LATENCY_BOUNDS_MS = [
	1, 2, 5, 10, 20, 50, 100, 200, 300, 500, 750, 1000, 2000, 5000, 10_000, 30_000,
] as const;

export const LATENCY_BUCKETS = LATENCY_BOUNDS_MS.length + 1;

export const emptyHistogram = (): number[] => new Array<number>(LATENCY_BUCKETS).fill(0);

/** Index of the bucket a duration falls into. */
export function latencyBucket(ms: number): number {
	const index = LATENCY_BOUNDS_MS.findIndex((bound) => ms <= bound);
	return index === -1 ? LATENCY_BOUNDS_MS.length : index;
}

/**
 * The `q` quantile (0 to 1) of a histogram, interpolated linearly inside the bucket that holds it, or null for
 * an empty histogram. The overflow bucket reports its lower bound: all that is known is that it is slower.
 */
export function quantileFromHistogram(hist: readonly number[], q: number): number | null {
	const total = hist.reduce((a, b) => a + b, 0);
	if (total <= 0) return null;
	const target = q * total;
	let seen = 0;
	for (let i = 0; i < hist.length; i++) {
		const count = hist[i] ?? 0;
		if (count > 0 && seen + count >= target) {
			const lower = i === 0 ? 0 : (LATENCY_BOUNDS_MS[i - 1] ?? 0);
			const upper = LATENCY_BOUNDS_MS[i];
			if (upper === undefined) return lower;
			return lower + ((target - seen) / count) * (upper - lower);
		}
		seen += count;
	}
	return LATENCY_BOUNDS_MS[LATENCY_BOUNDS_MS.length - 1] ?? null;
}
