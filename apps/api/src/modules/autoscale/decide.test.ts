import { ScalingSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	type DecideInput,
	decideReplicas,
	decideSleep,
	replicasForDeploy,
	type Sample,
} from "./decide";

const NOW = Date.parse("2026-03-10T10:00:00Z");
const MIN = 60_000;

/** 500 millicores and 512 MiB per replica: CPU percent 100 = 1 core = 200% of one replica's limit. */
const resources = { cpuMillis: 500, memoryMiB: 512 };

/** Samples whose per-replica CPU share is `sharePct` of the limit, for `ready` replicas. */
const cpuSamples = (sharePct: number, ready: number, n = 6): Sample[] =>
	Array.from({ length: n }, () => ({
		cpuPercent: (sharePct / 100) * (resources.cpuMillis / 10) * ready,
		memoryMiB: 100,
	}));

const scaling = (over: Record<string, unknown> = {}) =>
	ScalingSchema.parse({
		mode: "auto",
		minReplicas: 1,
		maxReplicas: 10,
		target: { cpuPercent: 70 },
		stabilizationSec: 60,
		...over,
	});

const input = (over: Partial<DecideInput> = {}): DecideInput => ({
	scaling: scaling(),
	maxReplicas: 10,
	resources,
	current: 2,
	ready: 2,
	samples: cpuSamples(70, 2),
	requestsPerSec: null,
	nowMs: NOW,
	lastScaleUpMs: null,
	lastScaleDownMs: null,
	...over,
});

describe("decideReplicas", () => {
	it("holds inside the tolerance band around the target", () => {
		for (const share of [64, 70, 76]) {
			const d = decideReplicas(input({ samples: cpuSamples(share, 2) }));
			expect(d.action).toBe("hold");
			expect(d.to).toBe(2);
		}
	});

	it("scales up with the Kubernetes rule ceil(current * value / target)", () => {
		const d = decideReplicas(input({ samples: cpuSamples(105, 2) }));
		expect(d).toMatchObject({ action: "up", to: 3 });
		expect(d.signals.cpuPercent).toBe(105);
		expect(d.signals.wanted.cpu).toBe(3);
		expect(d.reason).toContain("CPU 105%");
	});

	it("bounds a scale up to doubling and to the maximum", () => {
		const doubled = decideReplicas(input({ samples: cpuSamples(700, 2) }));
		expect(doubled).toMatchObject({ action: "up", to: 4 });
		const capped = decideReplicas(
			input({ current: 4, ready: 4, samples: cpuSamples(700, 4), maxReplicas: 5 }),
		);
		expect(capped).toMatchObject({ action: "up", to: 5 });
		const atMax = decideReplicas(
			input({ current: 5, ready: 5, samples: cpuSamples(700, 5), maxReplicas: 5 }),
		);
		expect(atMax.action).toBe("hold");
		expect(atMax.reason).toContain("maximum of 5");
	});

	it("waits out the scale up cooldown and says how long", () => {
		const recent = decideReplicas(
			input({ samples: cpuSamples(105, 2), lastScaleUpMs: NOW - 20_000 }),
		);
		expect(recent.action).toBe("hold");
		expect(recent.reason).toContain("scale up cooldown");
		expect(recent.reason).toContain("40s");
		const later = decideReplicas(
			input({ samples: cpuSamples(105, 2), lastScaleUpMs: NOW - 61_000 }),
		);
		expect(later.action).toBe("up");
	});

	it("a scale up is not held back by a recent scale down", () => {
		const d = decideReplicas(input({ samples: cpuSamples(105, 2), lastScaleDownMs: NOW - 5_000 }));
		expect(d.action).toBe("up");
	});

	it("scales down by at most a quarter, at least one replica", () => {
		const small = decideReplicas(input({ samples: cpuSamples(10, 2) }));
		expect(small).toMatchObject({ action: "down", to: 1 });
		const big = decideReplicas(
			input({
				current: 8,
				ready: 8,
				samples: cpuSamples(10, 8),
				scaling: scaling({ maxReplicas: 20 }),
				maxReplicas: 20,
			}),
		);
		expect(big).toMatchObject({ action: "down", to: 6 });
	});

	it("never scales below the minimum", () => {
		const d = decideReplicas(
			input({
				current: 3,
				ready: 3,
				samples: cpuSamples(5, 3),
				scaling: scaling({ minReplicas: 3 }),
			}),
		);
		expect(d.action).toBe("hold");
	});

	it("waits out the scale down cooldown after a scale up or a scale down", () => {
		const afterUp = decideReplicas(
			input({ samples: cpuSamples(10, 2), lastScaleUpMs: NOW - 120_000 }),
		);
		expect(afterUp.action).toBe("hold");
		expect(afterUp.reason).toContain("scale down cooldown");
		const afterDown = decideReplicas(
			input({ current: 4, ready: 4, samples: cpuSamples(10, 4), lastScaleDownMs: NOW - 299_000 }),
		);
		expect(afterDown.action).toBe("hold");
		const ok = decideReplicas(
			input({ current: 4, ready: 4, samples: cpuSamples(10, 4), lastScaleDownMs: NOW - 301_000 }),
		);
		expect(ok.action).toBe("down");
	});

	it("a scale down needs every look in the window to agree", () => {
		const samples = [...cpuSamples(10, 2, 5), ...cpuSamples(68, 2, 1)];
		const d = decideReplicas(input({ samples }));
		expect(d.action).toBe("hold");
		expect(d.reason).toContain("does not agree");
	});

	it("a scale down needs enough looks when the window is long", () => {
		const d = decideReplicas(input({ samples: cpuSamples(10, 2, 2) }));
		expect(d.action).toBe("hold");
	});

	it("holds while replicas are starting or unhealthy: only ready replicas count", () => {
		const d = decideReplicas(input({ current: 3, ready: 2, samples: cpuSamples(150, 2) }));
		expect(d.action).toBe("hold");
		expect(d.reason).toContain("1 of 3");
	});

	it("holds without metrics instead of guessing", () => {
		const d = decideReplicas(input({ samples: [] }));
		expect(d.action).toBe("hold");
		expect(d.reason).toContain("No metrics");
		expect(d.signals.cpuPercent).toBeNull();
	});

	it("never scales down while a targeted signal is missing", () => {
		const both = scaling({ target: { cpuPercent: 70, requestsPerReplicaPerSec: 10 } });
		const d = decideReplicas(
			input({ scaling: both, samples: cpuSamples(10, 2), requestsPerSec: null }),
		);
		expect(d.action).toBe("hold");
	});

	it("can still scale up from the signals that exist", () => {
		const both = scaling({ target: { cpuPercent: 70, requestsPerReplicaPerSec: 10 } });
		const d = decideReplicas(
			input({ scaling: both, samples: cpuSamples(150, 2), requestsPerSec: null }),
		);
		expect(d.action).toBe("up");
	});

	it("the highest of several signals wins on the way up", () => {
		const all = scaling({
			target: { cpuPercent: 70, memoryPercent: 50, requestsPerReplicaPerSec: 10 },
		});
		const d = decideReplicas(
			input({
				scaling: all,
				samples: Array.from({ length: 6 }, () => ({ cpuPercent: 70, memoryMiB: 2 * 512 * 0.5 })),
				requestsPerSec: 60,
			}),
		);
		// CPU and memory are on target; 60 req/s over 2 replicas is 30 each against a target of 10.
		expect(d.action).toBe("up");
		expect(d.signals.wanted).toMatchObject({ requests: 6 });
		expect(d.to).toBe(4);
	});

	it("the highest of several signals decides how far a scale down may go", () => {
		const all = scaling({ target: { cpuPercent: 70, requestsPerReplicaPerSec: 10 } });
		const d = decideReplicas(
			input({
				current: 8,
				ready: 8,
				scaling: all,
				maxReplicas: 20,
				samples: cpuSamples(10, 8),
				requestsPerSec: 55,
			}),
		);
		// Requests alone want ceil(8 * 6.875 / 10) = 6; CPU would allow 2. The step limit is 8 - 2 = 6.
		expect(d).toMatchObject({ action: "down", to: 6 });
	});

	it("uses the request signal alone when it is the only target", () => {
		const reqs = scaling({ target: { requestsPerReplicaPerSec: 10 } });
		const up = decideReplicas(input({ scaling: reqs, samples: [], requestsPerSec: 50 }));
		expect(up).toMatchObject({ action: "up", to: 4 });
		const down = decideReplicas(
			input({ current: 4, ready: 4, scaling: reqs, samples: [], requestsPerSec: 4 }),
		);
		expect(down).toMatchObject({ action: "down", to: 3 });
	});

	it("brings a service below its minimum or above its maximum back at once", () => {
		const below = decideReplicas(
			input({
				current: 1,
				ready: 1,
				scaling: scaling({ minReplicas: 3 }),
				samples: [],
				lastScaleUpMs: NOW - 1,
			}),
		);
		expect(below).toMatchObject({ action: "up", to: 3 });
		const above = decideReplicas(
			input({ current: 9, ready: 9, maxReplicas: 6, samples: [], lastScaleDownMs: NOW - 1 }),
		);
		expect(above).toMatchObject({ action: "down", to: 6 });
	});

	it("does nothing for a fixed service", () => {
		const d = decideReplicas(input({ scaling: ScalingSchema.parse({ sleep: { enabled: true } }) }));
		expect(d.action).toBe("hold");
	});

	it("records the signals it read", () => {
		const d = decideReplicas(input({ samples: cpuSamples(105, 2) }));
		expect(d.signals).toMatchObject({ readyReplicas: 2, memoryPercent: null, idleMinutes: null });
	});
});

describe("decideSleep", () => {
	const sleep = ScalingSchema.parse({ sleep: { enabled: true, idleMinutes: 10 } }).sleep;

	it("sleeps once nothing was requested for the idle time", () => {
		const d = decideSleep({
			sleep,
			nowMs: NOW,
			awakeSinceMs: NOW - 30 * MIN,
			lastRequestMs: NOW - 11 * MIN,
		});
		expect(d.sleep).toBe(true);
		expect(d.reason).toContain("11 minutes");
	});

	it("stays awake while requests keep coming", () => {
		const d = decideSleep({
			sleep,
			nowMs: NOW,
			awakeSinceMs: NOW - 60 * MIN,
			lastRequestMs: NOW - 2 * MIN,
		});
		expect(d.sleep).toBe(false);
	});

	it("a fresh deploy or wake restarts the idle clock", () => {
		const d = decideSleep({
			sleep,
			nowMs: NOW,
			awakeSinceMs: NOW - 3 * MIN,
			lastRequestMs: NOW - 40 * MIN,
		});
		expect(d.sleep).toBe(false);
		expect(Math.round(d.idleMinutes)).toBe(3);
	});

	it("a service that never had a request sleeps after the idle time from its start", () => {
		expect(
			decideSleep({ sleep, nowMs: NOW, awakeSinceMs: NOW - 9 * MIN, lastRequestMs: null }).sleep,
		).toBe(false);
		expect(
			decideSleep({ sleep, nowMs: NOW, awakeSinceMs: NOW - 10 * MIN, lastRequestMs: null }).sleep,
		).toBe(true);
	});
});

describe("replicasForDeploy", () => {
	const auto = scaling({ minReplicas: 2, maxReplicas: 8 });
	const state = (over = {}) => ({
		state: "awake" as const,
		currentReplicas: 5,
		specReplicas: 2,
		...over,
	});

	it("a fixed service deploys with its spec count", () => {
		expect(
			replicasForDeploy({ specReplicas: 3, scaling: undefined, maxReplicas: 10, state: state() }),
		).toBe(3);
		expect(
			replicasForDeploy({
				specReplicas: 3,
				scaling: ScalingSchema.parse({ sleep: { enabled: true } }),
				maxReplicas: 10,
				state: state(),
			}),
		).toBe(3);
	});

	it("an autoscaled service keeps the count the autoscaler reached", () => {
		expect(
			replicasForDeploy({ specReplicas: 2, scaling: auto, maxReplicas: 8, state: state() }),
		).toBe(5);
	});

	it("an edited initial count is a manual change and wins", () => {
		expect(
			replicasForDeploy({ specReplicas: 4, scaling: auto, maxReplicas: 8, state: state() }),
		).toBe(4);
	});

	it("a sleeping or new service starts from the spec count, inside the bounds", () => {
		expect(
			replicasForDeploy({
				specReplicas: 3,
				scaling: auto,
				maxReplicas: 8,
				state: state({ state: "asleep", currentReplicas: 0 }),
			}),
		).toBe(3);
		expect(replicasForDeploy({ specReplicas: 3, scaling: auto, maxReplicas: 8, state: null })).toBe(
			3,
		);
		expect(replicasForDeploy({ specReplicas: 1, scaling: auto, maxReplicas: 8, state: null })).toBe(
			2,
		);
		expect(
			replicasForDeploy({ specReplicas: 12, scaling: auto, maxReplicas: 8, state: null }),
		).toBe(8);
	});
});
