import { describe, expect, it } from "vitest";
import {
	ACTION_LABEL,
	ACTION_TONE,
	canWake,
	changeLine,
	replicasLine,
	type ScalingView,
	TRIGGER_LABEL,
} from "./scaling-activity-model";
import {
	defaultScalingForm,
	scalingFromForm,
	scalingSummary,
	scalingToForm,
	sleepBlocker,
} from "./scaling-model";

const view = (over: Partial<ScalingView> = {}): ScalingView => ({
	scalable: true,
	state: "awake",
	mode: "auto",
	readyReplicas: 3,
	desiredReplicas: 3,
	maxReplicas: 6,
	pendingDeploy: false,
	nodeCanSleep: true,
	...over,
});

describe("scaling form", () => {
	it("off leaves scaling out of the spec", () => {
		expect(scalingFromForm(defaultScalingForm)).toBeUndefined();
	});

	it("round-trips an autoscaled, sleeping service", () => {
		const spec = {
			mode: "auto" as const,
			minReplicas: 2,
			maxReplicas: 8,
			target: { cpuPercent: 65, requestsPerReplicaPerSec: 20 },
			scaleUpCooldownSec: 30,
			scaleDownCooldownSec: 600,
			stabilizationSec: 90,
			sleep: { enabled: true, idleMinutes: 15, wakeTimeoutSec: 20, confirmVolumes: true },
		};
		const form = scalingToForm(spec);
		expect(form).toMatchObject({
			enabled: true,
			mode: "auto",
			maxReplicas: "8",
			memoryPercent: "",
		});
		expect(scalingFromForm(form)).toEqual(spec);
	});

	it("fixed mode sends no targets or maximum", () => {
		const out = scalingFromForm({
			...defaultScalingForm,
			enabled: true,
			maxReplicas: "9",
			sleepEnabled: true,
		});
		expect(out).toMatchObject({ mode: "fixed", target: {} });
		expect(out).not.toHaveProperty("maxReplicas");
	});

	it("explains the settings in plain words", () => {
		expect(scalingSummary(defaultScalingForm)).toContain("always runs");
		const text = scalingSummary({
			...defaultScalingForm,
			enabled: true,
			mode: "auto",
			maxReplicas: "6",
			sleepEnabled: true,
			idleMinutes: "20",
		});
		expect(text).toContain("between 1 and 6");
		expect(text).toContain("CPU near 70%");
		expect(text).toContain("Sleeps after 20 minutes");
	});

	it("Kubernetes nodes cannot sleep", () => {
		expect(sleepBlocker({ runtime: "kubernetes" })).toContain("cannot put a service to sleep");
		expect(sleepBlocker({ runtime: "docker" })).toBeNull();
		expect(sleepBlocker(undefined)).toBeNull();
	});
});

describe("scaling activity wording", () => {
	it("covers every action and trigger", () => {
		for (const a of Object.keys(ACTION_LABEL)) expect(ACTION_TONE).toHaveProperty(a);
		expect(Object.keys(TRIGGER_LABEL)).toEqual(["auto", "manual", "waker", "deploy"]);
	});

	it("describes the replicas now and desired", () => {
		expect(replicasLine(view())).toBe("3 running");
		expect(replicasLine(view({ readyReplicas: 1, desiredReplicas: 3 }))).toBe("1 of 3 ready");
		expect(replicasLine(view({ state: "asleep" }))).toContain("Asleep");
		expect(replicasLine(view({ readyReplicas: null }))).toContain("Waiting");
	});

	it("describes a change", () => {
		expect(changeLine({ action: "scale_up", fromReplicas: 1, toReplicas: 3 })).toBe(
			"1 to 3 replicas",
		);
		expect(changeLine({ action: "sleep", fromReplicas: 2, toReplicas: 0 })).toBe("2 to sleep");
		expect(changeLine({ action: "wake", fromReplicas: 0, toReplicas: 1 })).toBe("to 1 replica");
	});

	it("shows Wake now only for a sleeping service and a person who may deploy", () => {
		expect(canWake(view({ state: "asleep" }), true)).toBe(true);
		expect(canWake(view({ state: "asleep" }), false)).toBe(false);
		expect(canWake(view(), true)).toBe(false);
	});
});
