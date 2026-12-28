import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { memoryUsePercent, NEAR_LIMIT_PERCENT } from "@wcws/shared";

type NodeOutputs = inferRouterOutputs<AppRouter>["metrics"]["node"];
export type Threshold = NodeOutputs["thresholds"][number];
export type ContainerRow = NodeOutputs["containers"]["items"][number];

export type ThresholdKey = "cpuPercent" | "memoryPercent" | "diskPercent";

/** The strictest enabled limit for a metric across rules: the line the chart draws. Null when nothing watches it. */
export function lowestLimit(thresholds: readonly Threshold[], key: ThresholdKey): Threshold | null {
	let best: Threshold | null = null;
	for (const t of thresholds) {
		const value = t[key];
		if (value === null) continue;
		const current = best?.[key];
		if (best === null || current === null || current === undefined || value < current) best = t;
	}
	return best;
}

/** Memory in use as a percentage of the limit, per bucket; empty where either is unknown. */
export function memoryPercent(series: {
	memoryBytes: ReadonlyArray<number | null>;
	memoryLimitBytes: ReadonlyArray<number | null>;
}): Array<number | null> {
	return series.memoryBytes.map((used, i) => {
		const limit = series.memoryLimitBytes[i];
		return used === null || limit === null || limit === undefined || limit <= 0
			? null
			: (used / limit) * 100;
	});
}

/** A flat series at `limit` over the same buckets, so a chart can draw the alert line. */
export function limitLine(length: number, limit: number | null): Array<number | null> {
	return new Array<number | null>(length).fill(limit);
}

export type TopMetric = "cpu" | "memory";

/** The busiest containers by CPU or memory; containers without a reading rank last. */
export function topContainers(
	items: readonly ContainerRow[],
	by: TopMetric,
	count = 5,
): ContainerRow[] {
	const read = (c: ContainerRow): number => (by === "cpu" ? c.cpuPercent : c.memoryBytes) ?? -1;
	return [...items].sort((a, b) => read(b) - read(a)).slice(0, count);
}

/** Phase of a container for the table: what the node said, or why there is nothing to say. */
export function phaseLabel(row: Pick<ContainerRow, "phase">): string {
	return row.phase ?? "not reported";
}

export const restartLabel = (restarts: number | null): string =>
	restarts === null ? "unknown" : restarts === 0 ? "none" : String(restarts);

/** How full a container's memory limit is when it is close to being killed for it; null while it has room or no reading. */
export function nearMemoryLimit(
	row: Pick<ContainerRow, "memoryBytes" | "memoryLimitMiB">,
): number | null {
	const percent = memoryUsePercent(
		row.memoryBytes === null ? null : row.memoryBytes / (1024 * 1024),
		row.memoryLimitMiB,
	);
	return percent !== null && percent >= NEAR_LIMIT_PERCENT ? percent : null;
}
