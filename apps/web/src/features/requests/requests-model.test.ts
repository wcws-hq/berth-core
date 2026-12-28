import { describe, expect, it } from "vitest";
import {
	errorPercent,
	formatMs,
	formatRatio,
	perMinute,
	type RequestSummary,
	silentSources,
	sourceState,
} from "./requests-model";

const source = (
	over: Partial<RequestSummary["sources"][number]> = {},
): RequestSummary["sources"][number] => ({
	nodeId: "nod_1",
	name: "edge-1",
	runtime: "docker",
	status: "online",
	lastRequestAt: null,
	...over,
});

describe("requests model", () => {
	it("formats latency and ratios", () => {
		expect(formatMs(null)).toBe("none");
		expect(formatMs(3.14)).toBe("3.1 ms");
		expect(formatMs(120.4)).toBe("120 ms");
		expect(formatMs(1500)).toBe("1.50 s");
		expect(formatRatio(null)).toBe("none");
		expect(formatRatio(0.0123)).toBe("1.23%");
		expect(formatRatio(0.5)).toBe("50.0%");
	});

	it("normalises buckets to requests per minute and leaves empty buckets as gaps", () => {
		expect(perMinute({ requests: [60, 0], stepSec: 120 })).toEqual([30, 0]);
		expect(errorPercent({ errorRate: [0.1, null] })).toEqual([10, null]);
	});

	it("tells apart no servers, a server that is waiting and data", () => {
		expect(sourceState({ sources: [], total: 0 })).toBe("no-servers");
		expect(sourceState({ sources: [source()], total: 0 })).toBe("waiting");
		expect(sourceState({ sources: [source()], total: 5 })).toBe("collecting");
		expect(
			sourceState({ sources: [source({ lastRequestAt: "2026-11-15T10:00:00Z" })], total: 0 }),
		).toBe("collecting");
	});

	it("explains why a server is silent, per runtime", () => {
		const hints = silentSources([
			source(),
			source({ name: "k8s", runtime: "kubernetes" }),
			source({ name: "off", status: "offline" }),
			source({ name: "new", status: "pending" }),
			source({ name: "seen", lastRequestAt: "2026-11-15T10:00:00Z" }),
		]);
		expect(hints.map((h) => h.name)).toEqual(["edge-1", "k8s", "off"]);
		expect(hints[1]?.hint).toMatch(/accessLog/);
		expect(hints[2]?.hint).toMatch(/offline/);
	});
});
