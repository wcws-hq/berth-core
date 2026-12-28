import { describe, expect, it } from "vitest";
import {
	COMMIT_TIGHT_PERCENT,
	memoryCommitment,
	memoryUsePercent,
	ServiceSpecSchema,
	serviceMemoryMiB,
} from "../src/index";

const spec = (extra: Record<string, unknown> = {}) =>
	ServiceSpecSchema.parse({
		source: { type: "image", image: "nginx:1.27.2" },
		nodeId: "nod_test",
		resources: { cpuMillis: 500, memoryMiB: 512 },
		...extra,
	});

describe("serviceMemoryMiB", () => {
	it("multiplies the limit by the replicas", () => {
		expect(serviceMemoryMiB(spec({ replicas: 3 }), "running")).toBe(1536);
	});

	it("counts nothing for a stopped service", () => {
		expect(serviceMemoryMiB(spec({ replicas: 3 }), "stopped")).toBe(0);
	});

	it("counts at least one replica for a service that sleeps and wakes on demand", () => {
		const sleepy = spec({ replicas: 0, scaling: { mode: "fixed", sleep: { enabled: true } } });
		expect(serviceMemoryMiB(sleepy, "running")).toBe(512);
	});
});

describe("memoryCommitment", () => {
	it("is ok well under the tight line", () => {
		const c = memoryCommitment(16_384, [1024, 2048, 3072]);
		expect(c.committedMiB).toBe(6144);
		expect(c.level).toBe("ok");
		expect(c.percent).toBeCloseTo(37.5);
	});

	it("turns tight at the tight line and over above 100 percent", () => {
		expect(memoryCommitment(1000, [COMMIT_TIGHT_PERCENT * 10]).level).toBe("tight");
		expect(memoryCommitment(1000, [1000]).level).toBe("tight");
		expect(memoryCommitment(1000, [1001]).level).toBe("over");
	});

	it("gives no verdict when the server memory is unknown", () => {
		expect(memoryCommitment(null, [512])).toEqual({
			committedMiB: 512,
			percent: null,
			level: null,
		});
	});
});

describe("memoryUsePercent", () => {
	it("reports how full the limit is", () => {
		expect(memoryUsePercent(497, 512)).toBeCloseTo(97.07, 1);
	});

	it("is null without a sample or a limit", () => {
		expect(memoryUsePercent(null, 512)).toBeNull();
		expect(memoryUsePercent(100, 0)).toBeNull();
	});
});
