import { DEPLOYMENT_STATUSES, type DeploymentStatus } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	buildTimeline,
	formatStageDuration,
	mapDeploymentToStages,
	STAGES,
	type StageKey,
	type StageState,
} from "./deploy-timeline-model";

const states = (input: Parameters<typeof mapDeploymentToStages>[0]): StageState[] =>
	mapDeploymentToStages(input).map((s) => s.state);

describe("STAGES", () => {
	it("is ordered queued -> healthcheck with distinct in-flight statuses", () => {
		expect(STAGES.map((s) => s.key)).toEqual([
			"queued",
			"build",
			"push",
			"scan",
			"deploy",
			"healthcheck",
		]);
		expect(new Set(STAGES.map((s) => s.status)).size).toBe(STAGES.length);
	});
});

describe("in-flight statuses", () => {
	const inFlight: [DeploymentStatus, number][] = [
		["queued", 0],
		["building", 1],
		["pushing", 2],
		["scanning", 3],
		["deploying", 4],
		["healthcheck", 5],
	];
	it.each(inFlight)("%s runs stage %i, earlier done, later pending", (status, idx) => {
		const result = states({ status });
		expect(result[idx]).toBe("running");
		expect(result.slice(0, idx).every((s) => s === "done")).toBe(true);
		expect(result.slice(idx + 1).every((s) => s === "pending")).toBe(true);
		const t = buildTimeline({ status });
		expect(t.activeKey).toBe(STAGES[idx]?.key);
		expect(t.terminal).toBe(false);
		expect(t.rolledBack).toBe(false);
	});

	it("marks skipped stages around the running one", () => {
		expect(states({ status: "deploying", skipped: ["scan", "healthcheck"] })).toEqual([
			"done",
			"done",
			"done",
			"skipped",
			"running",
			"skipped",
		]);
	});

	it("never skips the running stage itself", () => {
		expect(states({ status: "scanning", skipped: ["scan"] })[3]).toBe("running");
	});
});

describe("succeeded", () => {
	it("marks everything done and terminal", () => {
		const t = buildTimeline({ status: "succeeded" });
		expect(t.stages.every((s) => s.state === "done")).toBe(true);
		expect(t.terminal).toBe(true);
		expect(t.activeKey).toBeUndefined();
	});
	it("keeps skipped stages skipped", () => {
		expect(states({ status: "succeeded", skipped: ["push", "scan"] })).toEqual([
			"done",
			"done",
			"skipped",
			"skipped",
			"done",
			"done",
		]);
	});
});

describe("failed", () => {
	it("fails at failedAt, earlier done, later pending", () => {
		expect(states({ status: "failed", failedAt: "scan" })).toEqual([
			"done",
			"done",
			"done",
			"failed",
			"pending",
			"pending",
		]);
	});
	it("handles skipped stages before and after the failure", () => {
		expect(
			states({ status: "failed", failedAt: "deploy", skipped: ["push", "healthcheck"] }),
		).toEqual(["done", "done", "skipped", "done", "failed", "skipped"]);
	});
	it("falls back to the first non-skipped stage without failedAt", () => {
		expect(states({ status: "failed" })[0]).toBe("failed");
		expect(states({ status: "failed", skipped: ["queued", "build"] })).toEqual([
			"skipped",
			"skipped",
			"failed",
			"pending",
			"pending",
			"pending",
		]);
	});
	it("is terminal and not rolled back", () => {
		const t = buildTimeline({ status: "failed", failedAt: "build" });
		expect(t).toMatchObject({ terminal: true, rolledBack: false });
		expect(t.activeKey).toBeUndefined();
	});
});

describe("cancelled", () => {
	it("cancels the in-flight stage given by failedAt", () => {
		expect(states({ status: "cancelled", failedAt: "push" })).toEqual([
			"done",
			"done",
			"cancelled",
			"pending",
			"pending",
			"pending",
		]);
	});
	it("defaults to the first pending stage", () => {
		expect(states({ status: "cancelled" })).toEqual([
			"cancelled",
			"pending",
			"pending",
			"pending",
			"pending",
			"pending",
		]);
	});
	it("respects skipped stages", () => {
		expect(states({ status: "cancelled", failedAt: "deploy", skipped: ["scan"] })[3]).toBe(
			"skipped",
		);
	});
});

describe("rolled_back", () => {
	it("fails at rolledBackFrom and raises the rollback flag", () => {
		const t = buildTimeline({ status: "rolled_back", rolledBackFrom: "healthcheck" });
		expect(t.rolledBack).toBe(true);
		expect(t.terminal).toBe(true);
		expect(t.stages.map((s) => s.state)).toEqual([
			"done",
			"done",
			"done",
			"done",
			"done",
			"failed",
		]);
	});
	it("prefers rolledBackFrom over failedAt, and uses failedAt when alone", () => {
		expect(states({ status: "rolled_back", rolledBackFrom: "deploy", failedAt: "scan" })[4]).toBe(
			"failed",
		);
		expect(states({ status: "rolled_back", failedAt: "scan" })[3]).toBe("failed");
	});
	it("defaults to healthcheck", () => {
		expect(states({ status: "rolled_back" })[5]).toBe("failed");
	});
	it("keeps skipped stages", () => {
		expect(states({ status: "rolled_back", rolledBackFrom: "deploy", skipped: ["scan"] })).toEqual([
			"done",
			"done",
			"done",
			"skipped",
			"failed",
			"pending",
		]);
	});
});

describe("every shared status", () => {
	it.each(DEPLOYMENT_STATUSES)("%s yields six stages with at most one running", (status) => {
		const t = buildTimeline({ status, failedAt: "build" });
		expect(t.stages).toHaveLength(6);
		expect(t.stages.filter((s) => s.state === "running").length).toBeLessThanOrEqual(1);
		expect(t.terminal).toBe(["succeeded", "failed", "cancelled", "rolled_back"].includes(status));
	});
});

describe("durations", () => {
	it("attaches only provided durations", () => {
		const keys: StageKey[] = ["build", "scan"];
		const out = mapDeploymentToStages({
			status: "succeeded",
			durationsMs: { build: 72_000, scan: 840 },
		});
		expect(out.filter((s) => s.durationMs !== undefined).map((s) => s.key)).toEqual(keys);
		expect(out[1]?.durationMs).toBe(72_000);
	});
	it("keeps a zero duration", () => {
		expect(
			mapDeploymentToStages({ status: "succeeded", durationsMs: { queued: 0 } })[0]?.durationMs,
		).toBe(0);
	});
});

describe("formatStageDuration", () => {
	it.each([
		[840, "840ms"],
		[0, "0ms"],
		[999.6, "1s"],
		[12_400, "12s"],
		[59_400, "59s"],
		[60_000, "1m"],
		[72_000, "1m 12s"],
		[3_900_000, "1h 5m"],
		[7_200_000, "2h"],
		[-5, "0ms"],
		[Number.NaN, "0ms"],
	])("%d -> %s", (ms, expected) => {
		expect(formatStageDuration(ms)).toBe(expected);
	});
});
