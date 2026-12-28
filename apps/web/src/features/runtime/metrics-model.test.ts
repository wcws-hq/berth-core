import { describe, expect, it } from "vitest";
import {
	combineNodeSeries,
	findRange,
	formatBytes,
	formatPercent,
	formatRate,
	formatTick,
	hasData,
	latest,
	RANGES,
	rangeWindow,
	replicasAt,
	type Series,
	toPoints,
} from "./metrics-model";

const series = (over: Partial<Series>): Series => ({
	from: "",
	to: "",
	stepSec: 30,
	t: [0, 30_000, 60_000],
	cpuPercent: [null, null, null],
	memoryBytes: [null, null, null],
	memoryLimitBytes: [null, null, null],
	diskBytes: [null, null, null],
	netRxBytesPerSec: [null, null, null],
	netTxBytesPerSec: [null, null, null],
	...over,
});

describe("range windows", () => {
	it("anchors to the refresh interval so one interval is one cache key", () => {
		const hour = findRange("1h");
		const a = rangeWindow(hour, 1_700_000_005_000);
		const b = rangeWindow(hour, 1_700_000_009_000);
		expect(a).toEqual(b);
		expect(Date.parse(a.to) - Date.parse(a.from)).toBe(3_600_000 + 30_000);
	});

	it("falls back to one hour for unknown ids", () => {
		expect(findRange("nope").id).toBe("1h");
		expect(RANGES.map((r) => r.id)).toEqual(["1h", "6h", "24h", "7d"]);
	});
});

describe("chart points", () => {
	it("leaves gaps for missing samples instead of zeros", () => {
		const s = series({ cpuPercent: [1.5, null, 3] });
		const points = toPoints(s, { cpu: s.cpuPercent });
		expect(points).toEqual([{ t: 0, cpu: 1.5 }, { t: 30_000 }, { t: 60_000, cpu: 3 }]);
		expect(hasData(points)).toBe(true);
		expect(hasData(toPoints(s, { mem: s.memoryBytes }))).toBe(false);
	});

	it("finds the latest present value", () => {
		expect(latest([1, 2, null])).toBe(2);
		expect(latest([null, null])).toBeNull();
	});
});

describe("formatting", () => {
	it("formats bytes, rates and percentages", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1536)).toBe("1.50 KiB");
		expect(formatBytes(268_435_456)).toBe("256 MiB");
		expect(formatBytes(4 * 1024 ** 3)).toBe("4.00 GiB");
		expect(formatRate(2048)).toBe("2.00 KiB/s");
		expect(formatPercent(3.456)).toBe("3.5%");
		expect(formatPercent(250.4)).toBe("250%");
	});

	it("shows only the clock for windows up to a day", () => {
		const ms = Date.UTC(2026, 0, 5, 14, 30);
		expect(formatTick(ms, 3_600_000)).toMatch(/\d{2}:\d{2}/);
		expect(formatTick(ms, 7 * 86_400_000)).toMatch(/Jan/);
	});
});

describe("combineNodeSeries", () => {
	it("averages cpu, sums memory and ignores nodes that did not report", () => {
		const a = series({ cpuPercent: [10, 20, null], memoryBytes: [100, 200, null] });
		const b = series({ cpuPercent: [30, null, null], memoryBytes: [50, null, null] });
		const merged = combineNodeSeries([a, b]);
		expect(merged.cpuPercent).toEqual([20, 20, null]);
		expect(merged.memoryBytes).toEqual([150, 200, null]);
		expect(combineNodeSeries([]).t).toEqual([]);
	});
});

describe("replicasAt", () => {
	it("steps the count forward and leaves buckets before the first known count empty", () => {
		const steps = [
			{ t: 30_000, replicas: 2 },
			{ t: 90_000, replicas: 4 },
		];
		expect(replicasAt(steps, [0, 30_000, 60_000, 90_000, 120_000])).toEqual([null, 2, 2, 4, 4]);
	});

	it("returns no counts without steps", () => {
		expect(replicasAt([], [0, 30_000])).toEqual([null, null]);
	});
});
