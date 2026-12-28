import type { CheckStreaks } from "@wcws/db";
import {
	judgeHttpAnswer,
	judgeTlsPeer,
	parseStatusExpectation,
	StatusSlugSchema,
	tlsDaysLeft,
} from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { addBuckets, dayState, EMPTY_BUCKET, percentile, uptimePercent, worstState } from "./math";
import {
	CONFIRM_DELAY_SEC,
	certLevel,
	certNoticeDue,
	EMPTY_STREAKS,
	nextCheckState,
	nextDelaySec,
	type RunOutcome,
	withJitter,
} from "./state";

type Run = "ok" | "slow" | "fail";
const OUTCOME: Record<Run, RunOutcome> = {
	ok: { ok: true, slow: false },
	slow: { ok: true, slow: true },
	fail: { ok: false, slow: false },
};

/** Feed a sequence of answers through the state machine; returns the state after each. */
function play(runs: Run[], retries = 2, from: "unknown" | "up" | "down" | "degraded" = "unknown") {
	let state = from;
	let streaks: CheckStreaks = { ...EMPTY_STREAKS };
	const seen: string[] = [];
	for (const run of runs) {
		const d = nextCheckState({ state, streaks }, OUTCOME[run], retries);
		state = d.state;
		streaks = d.streaks;
		seen.push(state);
	}
	return seen;
}

describe("check state machine", () => {
	it("takes the first good answer as up", () => {
		expect(play(["ok"])).toEqual(["up"]);
	});

	it("needs retries + 1 failures in a row before a check is down", () => {
		expect(play(["fail", "fail", "fail"], 2, "up")).toEqual(["up", "up", "down"]);
		expect(play(["fail", "fail"], 1, "up")).toEqual(["up", "down"]);
		expect(play(["fail"], 0, "up")).toEqual(["down"]);
	});

	it("a single good answer in between resets the count of failures", () => {
		expect(play(["fail", "fail", "ok", "fail", "fail"], 2, "up")).toEqual([
			"up",
			"up",
			"up",
			"up",
			"up",
		]);
	});

	it("an unknown check that keeps failing goes down, not up", () => {
		expect(play(["fail", "fail", "fail"], 2, "unknown")).toEqual(["unknown", "unknown", "down"]);
	});

	it("leaves down only after two good answers in a row (hysteresis)", () => {
		expect(play(["ok", "fail", "ok", "ok"], 0, "down")).toEqual(["down", "down", "down", "up"]);
	});

	it("up becomes degraded after three slow answers in a row, and a fast one in between resets it", () => {
		expect(play(["slow", "slow", "slow"], 2, "up")).toEqual(["up", "up", "degraded"]);
		expect(play(["slow", "slow", "ok", "slow", "slow"], 2, "up")).toEqual([
			"up",
			"up",
			"up",
			"up",
			"up",
		]);
	});

	it("degraded needs three fast answers to be up again", () => {
		expect(play(["ok", "ok", "slow", "ok", "ok", "ok"], 2, "degraded")).toEqual([
			"degraded",
			"degraded",
			"degraded",
			"degraded",
			"degraded",
			"up",
		]);
	});

	it("a degraded check that fails enough is down", () => {
		expect(play(["fail", "fail", "fail"], 2, "degraded")).toEqual(["degraded", "degraded", "down"]);
	});

	it("reports changes and when it is still confirming", () => {
		const first = nextCheckState({ state: "up", streaks: { ...EMPTY_STREAKS } }, OUTCOME.fail, 2);
		expect(first).toMatchObject({ state: "up", changed: false, confirming: true });
		const down = nextCheckState(
			{ state: "up", streaks: { fail: 2, ok: 0, slow: 0, fast: 0 } },
			OUTCOME.fail,
			2,
		);
		expect(down).toMatchObject({ state: "down", changed: true, confirming: false });
		const recovering = nextCheckState({ state: "down", streaks: down.streaks }, OUTCOME.ok, 2);
		expect(recovering).toMatchObject({ state: "down", changed: false, confirming: true });
	});

	it("looks again quickly while confirming and at the interval otherwise", () => {
		expect(nextDelaySec(300, true)).toBe(CONFIRM_DELAY_SEC);
		expect(nextDelaySec(30, true)).toBe(CONFIRM_DELAY_SEC);
		expect(nextDelaySec(5, true)).toBe(5);
		expect(nextDelaySec(300, false)).toBe(300);
	});

	it("keeps jitter inside plus or minus ten percent", () => {
		expect(withJitter(100, () => 0)).toBeCloseTo(90);
		expect(withJitter(100, () => 0.5)).toBeCloseTo(100);
		expect(withJitter(100, () => 0.999999)).toBeCloseTo(110, 3);
	});
});

describe("certificate notices", () => {
	it("maps days left to a level", () => {
		expect(certLevel(40, 14, 3)).toBeNull();
		expect(certLevel(14, 14, 3)).toBe("warning");
		expect(certLevel(3, 14, 3)).toBe("critical");
		expect(certLevel(0, 14, 3)).toBe("critical");
		expect(certLevel(-1, 14, 3)).toBe("expired");
		expect(certLevel(null, 14, 3)).toBeNull();
	});

	it("announces a level once and again only when it gets worse", () => {
		expect(certNoticeDue("warning", null)).toBe(true);
		expect(certNoticeDue("warning", "warning")).toBe(false);
		expect(certNoticeDue("critical", "warning")).toBe(true);
		expect(certNoticeDue("warning", "critical")).toBe(false);
		expect(certNoticeDue(null, "critical")).toBe(false);
	});
});

describe("uptime math", () => {
	it("is the share of good answers, leaving maintenance out of both sides", () => {
		expect(uptimePercent({ total: 1000, failed: 1, maintenance: 0 })).toBe(99.9);
		expect(uptimePercent({ total: 100, failed: 10, maintenance: 0 })).toBe(90);
		// 20 answers in maintenance are neither good nor bad
		expect(uptimePercent({ total: 120, failed: 10, maintenance: 20 })).toBe(90);
		expect(uptimePercent({ total: 100, failed: 0, maintenance: 0 })).toBe(100);
	});

	it("is unknown, not 100, when nothing counts", () => {
		expect(uptimePercent(EMPTY_BUCKET)).toBeNull();
		expect(uptimePercent({ total: 30, failed: 0, maintenance: 30 })).toBeNull();
	});

	it("adds buckets", () => {
		expect(
			addBuckets({ total: 3, failed: 1, maintenance: 0 }, { total: 4, failed: 0, maintenance: 2 }),
		).toEqual({ total: 7, failed: 1, maintenance: 2 });
	});

	it("colours a day", () => {
		expect(dayState(EMPTY_BUCKET)).toBe("unknown");
		expect(dayState({ total: 10, failed: 0, maintenance: 0 })).toBe("operational");
		expect(dayState({ total: 10, failed: 0, maintenance: 10 })).toBe("maintenance");
		expect(dayState({ total: 1000, failed: 5, maintenance: 0 })).toBe("degraded");
		expect(dayState({ total: 100, failed: 30, maintenance: 0 })).toBe("outage");
	});

	it("takes nearest-rank percentiles", () => {
		const v = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
		expect(percentile(v, 50)).toBe(50);
		expect(percentile(v, 95)).toBe(100);
		expect(percentile([7], 95)).toBe(7);
		expect(percentile([], 50)).toBeNull();
	});

	it("ranks states so the worst one wins", () => {
		expect(worstState(["operational", "degraded", "outage"])).toBe("outage");
		expect(worstState(["operational", "maintenance"])).toBe("maintenance");
		expect(worstState(["unknown", "operational"])).toBe("operational");
		expect(worstState([])).toBe("unknown");
	});
});

describe("check contracts", () => {
	it("parses status expectations", () => {
		expect(parseStatusExpectation("200-299,301, 404")).toEqual([
			{ from: 200, to: 299 },
			{ from: 301, to: 301 },
			{ from: 404, to: 404 },
		]);
		for (const bad of [
			"",
			"abc",
			"99",
			"200-",
			"300-200",
			"600",
			"200,,300",
			"1,2,3,4,5,6,7,8,9,10,11",
		]) {
			expect(parseStatusExpectation(bad), bad).toBeNull();
		}
	});

	it("judges status and keyword", () => {
		const base = { expectStatus: "200-299", keyword: null, keywordMode: "present" as const };
		expect(judgeHttpAnswer(base, { status: 204, body: "" }).ok).toBe(true);
		expect(judgeHttpAnswer(base, { status: 503, body: "" })).toEqual({
			ok: false,
			error: "Unexpected status 503.",
		});
		const present = { ...base, keyword: "ready" };
		expect(judgeHttpAnswer(present, { status: 200, body: "all ready" }).ok).toBe(true);
		expect(judgeHttpAnswer(present, { status: 200, body: "starting" }).ok).toBe(false);
		const absent = { ...base, keyword: "maintenance", keywordMode: "absent" as const };
		expect(judgeHttpAnswer(absent, { status: 200, body: "all good" }).ok).toBe(true);
		expect(judgeHttpAnswer(absent, { status: 200, body: "down for maintenance" }).ok).toBe(false);
	});

	it("judges a certificate", () => {
		const now = new Date("2026-01-01T00:00:00Z");
		const inDays = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString();
		expect(judgeTlsPeer({ expiresAt: inDays(30), authorized: true }, now)).toEqual({
			ok: true,
			tlsDaysLeft: 30,
		});
		expect(judgeTlsPeer({ expiresAt: inDays(-2), authorized: true }, now)).toMatchObject({
			ok: false,
			tlsDaysLeft: -2,
		});
		expect(judgeTlsPeer({ expiresAt: inDays(30), authorized: false }, now)).toMatchObject({
			ok: false,
			tlsDaysLeft: 30,
		});
		expect(tlsDaysLeft("not a date", now)).toBeNull();
	});

	it("validates status page addresses", () => {
		expect(StatusSlugSchema.parse("Acme-Status")).toBe("acme-status");
		for (const bad of [
			"ab",
			"api",
			"feed",
			"Status",
			"-x-",
			"a b",
			"a/b",
			"../etc",
			"x".repeat(49),
		]) {
			expect(StatusSlugSchema.safeParse(bad).success, bad).toBe(false);
		}
	});
});
