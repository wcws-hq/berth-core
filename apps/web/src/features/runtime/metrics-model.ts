import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";

export type Series = inferRouterOutputs<AppRouter>["metrics"]["node"]["series"];

export interface RangePreset {
	id: string;
	label: string;
	spanMs: number;
}

export const RANGES: readonly RangePreset[] = [
	{ id: "1h", label: "1 hour", spanMs: 3_600_000 },
	{ id: "6h", label: "6 hours", spanMs: 6 * 3_600_000 },
	{ id: "24h", label: "24 hours", spanMs: 24 * 3_600_000 },
	{ id: "7d", label: "7 days", spanMs: 7 * 24 * 3_600_000 },
];

/** How often the window slides forward and the charts refetch. */
export const REFRESH_MS = 30_000;

/**
 * The query window for a preset. `now` is floored to the refresh interval so every render in the
 * same interval asks for the same range (one cache entry) instead of a new one per millisecond.
 */
export function rangeWindow(preset: RangePreset, now: number): { from: string; to: string } {
	const anchor = Math.floor(now / REFRESH_MS) * REFRESH_MS;
	return {
		from: new Date(anchor - preset.spanMs).toISOString(),
		to: new Date(anchor + REFRESH_MS).toISOString(),
	};
}

export function findRange(id: string | null | undefined): RangePreset {
	return RANGES.find((r) => r.id === id) ?? (RANGES[0] as RangePreset);
}

export interface ChartPoint {
	t: number;
	[key: string]: number;
}

/** One record per bucket. Missing samples leave the key out so the chart shows a gap, not a zero. */
export function toPoints(
	series: Pick<Series, "t">,
	columns: Record<string, ReadonlyArray<number | null>>,
): ChartPoint[] {
	return series.t.map((t, i) => {
		const point: ChartPoint = { t };
		for (const [key, values] of Object.entries(columns)) {
			const value = values[i];
			if (value !== null && value !== undefined) point[key] = value;
		}
		return point;
	});
}

export const hasData = (points: readonly ChartPoint[]): boolean =>
	points.some((p) => Object.keys(p).length > 1);

/** Last non-null value, or null when the whole window is empty. */
export function latest(values: ReadonlyArray<number | null>): number | null {
	for (let i = values.length - 1; i >= 0; i--) {
		const v = values[i];
		if (v !== null && v !== undefined) return v;
	}
	return null;
}

export const present = (values: ReadonlyArray<number | null>): number[] =>
	values.filter((v): v is number => v !== null);

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"] as const;

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < UNITS.length - 1) {
		value /= 1024;
		unit++;
	}
	const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
	return `${value.toFixed(digits)} ${UNITS[unit]}`;
}

export const formatRate = (bytesPerSec: number): string => `${formatBytes(bytesPerSec)}/s`;

export const formatPercent = (value: number): string =>
	`${value >= 100 ? Math.round(value) : value.toFixed(1)}%`;

/** Axis tick: clock time for short windows, date and hour for long ones. */
export function formatTick(ms: number, spanMs: number): string {
	const d = new Date(ms);
	const clock = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
	if (spanMs <= 24 * 3_600_000) return clock;
	return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${clock}`;
}

/**
 * Combine several nodes' series on the shared bucket grid: CPU is averaged over the nodes that
 * reported in the bucket, memory is summed. Requests with the same range share the same grid.
 */
export function combineNodeSeries(all: readonly Series[]): {
	t: number[];
	cpuPercent: Array<number | null>;
	memoryBytes: Array<number | null>;
	memoryLimitBytes: Array<number | null>;
} {
	const first = all[0];
	if (!first) return { t: [], cpuPercent: [], memoryBytes: [], memoryLimitBytes: [] };
	const t = first.t;
	const cpuPercent: Array<number | null> = [];
	const memoryBytes: Array<number | null> = [];
	const memoryLimitBytes: Array<number | null> = [];
	for (let i = 0; i < t.length; i++) {
		const cpu = all.flatMap((s) => (s.cpuPercent[i] == null ? [] : [s.cpuPercent[i] as number]));
		const mem = all.flatMap((s) => (s.memoryBytes[i] == null ? [] : [s.memoryBytes[i] as number]));
		const lim = all.flatMap((s) =>
			s.memoryLimitBytes[i] == null ? [] : [s.memoryLimitBytes[i] as number],
		);
		cpuPercent.push(cpu.length ? cpu.reduce((a, b) => a + b, 0) / cpu.length : null);
		memoryBytes.push(mem.length ? mem.reduce((a, b) => a + b, 0) : null);
		memoryLimitBytes.push(lim.length ? lim.reduce((a, b) => a + b, 0) : null);
	}
	return { t, cpuPercent, memoryBytes, memoryLimitBytes };
}

export interface ReplicaStep {
	t: number;
	replicas: number;
}

/**
 * The replica count at each chart bucket, from a step series (the count the window starts at, then each
 * change). Buckets before the first step have no value, so the overlay starts where the count is known.
 */
export function replicasAt(
	steps: readonly ReplicaStep[],
	buckets: readonly number[],
): Array<number | null> {
	let next = 0;
	let current: number | null = null;
	return buckets.map((t) => {
		while (next < steps.length && (steps[next]?.t ?? Number.POSITIVE_INFINITY) <= t) {
			current = steps[next]?.replicas ?? current;
			next++;
		}
		return current;
	});
}
