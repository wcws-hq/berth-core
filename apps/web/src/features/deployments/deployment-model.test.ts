import { describe, expect, it } from "vitest";
import {
	actorLabel,
	appendTail,
	isActiveStatus,
	MAX_TAIL_LINES,
	shortCommit,
	stageProfile,
	statusFilter,
	type TailLine,
	triggerLabel,
} from "./deployment-model";

const sys = (text: string, ts: string) => ({ text, stream: "system", ts });

describe("status helpers", () => {
	it("treats queued and every pipeline stage as active", () => {
		expect(isActiveStatus("queued")).toBe(true);
		expect(isActiveStatus("healthcheck")).toBe(true);
		expect(isActiveStatus("succeeded")).toBe(false);
		expect(isActiveStatus("rolled_back")).toBe(false);
	});

	it("maps filter choices to API status arrays", () => {
		expect(statusFilter("any")).toBeUndefined();
		expect(statusFilter("failed")).toEqual(["failed"]);
		expect(statusFilter("active")).toEqual([
			"queued",
			"building",
			"pushing",
			"scanning",
			"deploying",
			"healthcheck",
		]);
	});

	it("labels triggers and actors", () => {
		expect(triggerLabel("webhook")).toBe("Git push");
		expect(triggerLabel("something-new")).toBe("something-new");
		expect(actorLabel({ trigger: "manual", triggeredByName: "Amina Rahman" })).toBe("Amina Rahman");
		expect(actorLabel({ trigger: "webhook", triggeredByName: null })).toBe("Git provider");
		expect(actorLabel({ trigger: "restart", triggeredByName: null })).toBe("System");
		expect(shortCommit("a1b2c3d4e5f60718")).toBe("a1b2c3d");
		expect(shortCommit(null)).toBeNull();
	});
});

describe("stageProfile", () => {
	const t0 = Date.parse("2026-01-01T10:00:00.000Z");
	const lines = [
		sys("Deployment dep_1 started", "2026-01-01T10:00:00.000Z"),
		sys("Stage: deploying", "2026-01-01T10:00:02.000Z"),
		{ text: "pulling image", stream: "stdout", ts: "2026-01-01T10:00:03.000Z" },
		sys("Stage: healthcheck", "2026-01-01T10:00:09.000Z"),
	];

	it("marks build, push and scan as skipped for an image deployment and times each stage", () => {
		const profile = stageProfile(lines, "succeeded", t0 + 15_000);
		expect(profile.skipped).toEqual(["build", "push", "scan"]);
		expect(profile.durationsMs).toEqual({ deploy: 7000, healthcheck: 6000 });
		expect(profile.failedAt).toBeUndefined();
	});

	it("treats the health check as run when the deploy stage gated on health itself", () => {
		const profile = stageProfile(
			[
				sys("Stage: deploying", "2026-01-01T10:00:02.000Z"),
				sys("Deployment succeeded in 6.5s.", "2026-01-01T10:00:09.000Z"),
			],
			"succeeded",
			t0 + 9000,
		);
		expect(profile.skipped).toEqual(["build", "push", "scan"]);
	});

	it("reports the last stage that started as the failing one", () => {
		const profile = stageProfile(lines, "failed", t0 + 12_000);
		expect(profile.failedAt).toBe("healthcheck");
		expect(profile.durationsMs.healthcheck).toBe(3000);
	});

	it("does not count log text from the container as a stage marker", () => {
		const fake = [{ text: "Stage: building", stream: "stdout", ts: "2026-01-01T10:00:00.000Z" }];
		expect(stageProfile(fake, "deploying", null).durationsMs).toEqual({});
	});

	it("handles a deployment that never left the queue", () => {
		expect(stageProfile([], "cancelled", null).failedAt).toBe("queued");
		expect(stageProfile([], "queued", null)).toEqual({ skipped: [], durationsMs: {} });
	});

	it("does not skip stages that have not happened yet on a running deployment", () => {
		const profile = stageProfile(
			[sys("Stage: building", "2026-01-01T10:00:00.000Z")],
			"building",
			t0 + 4000,
		);
		expect(profile.skipped).toEqual([]);
		expect(profile.durationsMs.build).toBe(4000);
	});
});

describe("appendTail", () => {
	const line = (id: number): TailLine => ({
		id,
		ts: "2026-01-01T10:00:00.000Z",
		stream: "stdout",
		line: `l${id}`,
	});

	it("appends new lines in order and drops replays after a reconnect", () => {
		const first = appendTail([], [line(1), line(2)]);
		expect(first.map((l) => l.id)).toEqual([1, 2]);
		const replay = appendTail(first, [line(1), line(2), line(3)]);
		expect(replay.map((l) => l.id)).toEqual([1, 2, 3]);
		expect(appendTail(replay, [line(2)])).toBe(replay);
	});

	it("keeps only the newest lines beyond the cap", () => {
		const big = Array.from({ length: MAX_TAIL_LINES + 5 }, (_, i) => line(i + 1));
		const out = appendTail([], big);
		expect(out).toHaveLength(MAX_TAIL_LINES);
		expect(out[0]?.id).toBe(6);
	});
});
