import { describe, expect, it } from "vitest";
import {
	type ContainerRow,
	limitLine,
	lowestLimit,
	memoryPercent,
	nearMemoryLimit,
	restartLabel,
	type Threshold,
	topContainers,
} from "./monitoring-model";

const rule = (over: Partial<Threshold>): Threshold => ({
	ruleId: "nrl_1",
	name: "rule",
	cpuPercent: null,
	memoryPercent: null,
	diskPercent: null,
	minutes: 5,
	...over,
});

const row = (name: string, cpu: number | null, mem: number | null): ContainerRow => ({
	serviceId: name,
	name,
	projectId: "p",
	projectName: "Storefront",
	environmentName: "Production",
	nodeId: "n",
	nodeName: "edge-1",
	phase: "running",
	readyReplicas: 1,
	desiredReplicas: 1,
	restarts: 0,
	cpuPercent: cpu,
	memoryBytes: mem,
	memoryLimitMiB: 512,
	netRxBytesPerSec: null,
	netTxBytesPerSec: null,
	sampledAt: "2026-11-15T10:00:00.000Z",
});

describe("monitoring model", () => {
	it("picks the strictest limit per metric and none when nothing watches it", () => {
		const rules = [
			rule({ name: "a", cpuPercent: 90, diskPercent: 95 }),
			rule({ name: "b", cpuPercent: 80 }),
		];
		expect(lowestLimit(rules, "cpuPercent")?.name).toBe("b");
		expect(lowestLimit(rules, "diskPercent")?.name).toBe("a");
		expect(lowestLimit(rules, "memoryPercent")).toBeNull();
		expect(lowestLimit([], "cpuPercent")).toBeNull();
	});

	it("computes memory percent and leaves unknown buckets empty", () => {
		expect(
			memoryPercent({ memoryBytes: [50, null, 10], memoryLimitBytes: [200, 200, null] }),
		).toEqual([25, null, null]);
		expect(limitLine(3, 80)).toEqual([80, 80, 80]);
		expect(limitLine(2, null)).toEqual([null, null]);
	});

	it("ranks containers and puts unreported ones last", () => {
		const items = [row("a", 5, 300), row("b", 90, 100), row("c", null, null), row("d", 40, 900)];
		expect(topContainers(items, "cpu", 3).map((c) => c.name)).toEqual(["b", "d", "a"]);
		expect(topContainers(items, "memory", 2).map((c) => c.name)).toEqual(["d", "a"]);
	});

	it("words restarts", () => {
		expect(restartLabel(null)).toBe("unknown");
		expect(restartLabel(0)).toBe("none");
		expect(restartLabel(4)).toBe("4");
	});

	it("flags a container only when it is near its memory limit", () => {
		const mib = 1024 * 1024;
		expect(nearMemoryLimit({ memoryBytes: 497 * mib, memoryLimitMiB: 512 })).toBeCloseTo(97.07, 1);
		expect(nearMemoryLimit({ memoryBytes: 461 * mib, memoryLimitMiB: 512 })).toBeCloseTo(90.04, 1);
		expect(nearMemoryLimit({ memoryBytes: 460 * mib, memoryLimitMiB: 512 })).toBeNull();
		expect(nearMemoryLimit({ memoryBytes: 300 * mib, memoryLimitMiB: 512 })).toBeNull();
		expect(nearMemoryLimit({ memoryBytes: null, memoryLimitMiB: 512 })).toBeNull();
	});
});
