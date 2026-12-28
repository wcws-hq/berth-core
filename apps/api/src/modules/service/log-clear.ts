import { type LogRange, logSince } from "@wcws/shared";

export type ClearMarker = { containerId: string | null; clearedAt: Date };

/** The latest clear that applies to what is being read: the whole service's, and the chosen container's own. */
export function appliedClear(
	markers: readonly ClearMarker[],
	containerId: string | undefined,
): Date | null {
	let latest: Date | null = null;
	for (const m of markers) {
		if (m.containerId !== null && m.containerId !== containerId) continue;
		if (latest === null || m.clearedAt > latest) latest = m.clearedAt;
	}
	return latest;
}

/**
 * The engine's `since` (unix seconds) for a read: the chosen time range and the last clear, whichever is later, so
 * a clear never lets older lines back in and never reaches further back than the range the reader chose. The clear
 * is rounded up to the next whole second, because `since` has no finer unit and a line from the same second as the
 * clear must stay hidden.
 */
export function logsSince(
	range: LogRange | undefined,
	clearedAt: Date | null,
	nowMs: number,
): number | undefined {
	const fromRange = logSince(range, nowMs);
	if (clearedAt === null) return fromRange;
	const fromClear = Math.ceil(clearedAt.getTime() / 1000);
	return fromRange === undefined ? fromClear : Math.max(fromRange, fromClear);
}
