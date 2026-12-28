import { describe, expect, it } from "vitest";
import { evaluateServiceSpecPolicy } from "../src/policy";
import {
	decideStep,
	earlyBreach,
	evaluateSlo,
	evaluationWindow,
	SLO_DEFAULTS,
	SLO_MAX_EXTENSIONS,
	SLO_SETTLE_SEC,
	SloSchema,
	stepDeadlineMs,
} from "../src/slo";
import { ServiceSpecSchema, StrategySchema } from "../src/spec";

const sample = (requests: number, errors = 0, p95Ms: number | null = 40) => ({
	requests,
	errors,
	p95Ms,
});
const slo = (over: Record<string, unknown> = {}) => SloSchema.parse(over);

describe("strategy.slo schema", () => {
	it("fills the documented defaults", () => {
		expect(SLO_DEFAULTS).toMatchObject({
			steps: [5, 25, 50],
			observeSec: 120,
			minRequests: 30,
			maxErrorRatePct: 2,
			onInsufficientTraffic: "extend",
			requireHealthy: true,
		});
		expect(SLO_DEFAULTS.maxP95Ms).toBeUndefined();
	});

	it("rejects steps that do not increase, leave 1..99, or observe less than 30 seconds", () => {
		expect(SloSchema.safeParse({ steps: [10, 10] }).success).toBe(false);
		expect(SloSchema.safeParse({ steps: [50, 25] }).success).toBe(false);
		expect(SloSchema.safeParse({ steps: [0] }).success).toBe(false);
		expect(SloSchema.safeParse({ steps: [100] }).success).toBe(false);
		expect(SloSchema.safeParse({ observeSec: 29 }).success).toBe(false);
	});

	it("is valid only for the canary strategy and absent by default", () => {
		expect(StrategySchema.parse({ type: "canary" }).slo).toBeUndefined();
		expect(StrategySchema.safeParse({ type: "canary", slo: {} }).success).toBe(true);
		const bad = StrategySchema.safeParse({ type: "rolling", slo: {} });
		expect(bad.success).toBe(false);
		expect(bad.error?.issues[0]?.path).toEqual(["slo"]);
	});
});

describe("evaluateSlo", () => {
	it("is insufficient with zero traffic and not failing", () => {
		const e = evaluateSlo(slo(), sample(0, 0, null), sample(500));
		expect(e.verdict).toBe("insufficient");
		expect(e.failing).toBe(false);
		expect(e.canary.errorRatePct).toBeNull();
	});

	it("is insufficient below minRequests, failing when the few requests already exceed the error limit", () => {
		expect(evaluateSlo(slo(), sample(10, 0), sample(500)).failing).toBe(false);
		expect(evaluateSlo(slo(), sample(10, 5), sample(500)).failing).toBe(true);
	});

	it("passes at exactly the error limit and breaches just above it (5xx only)", () => {
		expect(evaluateSlo(slo(), sample(100, 2), sample(500)).verdict).toBe("pass");
		const over = evaluateSlo(slo(), sample(100, 3), sample(500));
		expect(over.verdict).toBe("breach");
		expect(over.reasons[0]).toMatch(/3\.00%|3%/);
	});

	it("breaches on an absolute p95 ceiling", () => {
		const e = evaluateSlo(slo({ maxP95Ms: 100 }), sample(60, 0, 250), sample(500, 0, 80));
		expect(e.verdict).toBe("breach");
		expect(e.reasons.join(" ")).toMatch(/250 ms.*100 ms/);
	});

	it("breaches on a p95 regression against the stable revision of the same window", () => {
		const s = slo({ maxP95RegressionPct: 20 });
		expect(evaluateSlo(s, sample(60, 0, 119), sample(500, 0, 100)).verdict).toBe("pass");
		const e = evaluateSlo(s, sample(60, 0, 130), sample(500, 0, 100));
		expect(e.verdict).toBe("breach");
		expect(e.reasons.join(" ")).toMatch(/30%.*slower/);
	});

	it("skips the regression check when stable has too little traffic to compare", () => {
		const e = evaluateSlo(slo({ maxP95RegressionPct: 5 }), sample(60, 0, 500), sample(3, 0, 10));
		expect(e.verdict).toBe("pass");
	});
});

describe("decisions", () => {
	it("advances on pass and aborts on breach, early and at the deadline", () => {
		const pass = evaluateSlo(slo(), sample(100, 0), sample(100));
		const breach = evaluateSlo(slo(), sample(100, 10), sample(100));
		expect(decideStep(slo(), pass, 0).action).toBe("advance");
		expect(decideStep(slo(), breach, 0).action).toBe("abort");
		expect(earlyBreach(breach)?.action).toBe("abort");
		expect(earlyBreach(pass)).toBeNull();
	});

	it("extends a step with too little traffic up to the cap, then rolls back", () => {
		const few = evaluateSlo(slo(), sample(3), sample(100));
		for (let used = 0; used < SLO_MAX_EXTENSIONS; used++) {
			expect(decideStep(slo(), few, used).action).toBe("extend");
		}
		const last = decideStep(slo(), few, SLO_MAX_EXTENSIONS);
		expect(last).toMatchObject({ action: "abort", verdict: "insufficient_rollback" });
	});

	it("honours the traffic policy: promote, rollback, and never promote a canary that is already failing", () => {
		const few = evaluateSlo(slo({ onInsufficientTraffic: "promote" }), sample(3), sample(100));
		expect(decideStep(slo({ onInsufficientTraffic: "promote" }), few, 0).action).toBe("promote");
		expect(decideStep(slo({ onInsufficientTraffic: "rollback" }), few, 0).action).toBe("abort");
		const failing = evaluateSlo(slo(), sample(4, 4), sample(100));
		expect(decideStep(slo({ onInsufficientTraffic: "promote" }), failing, 0).action).toBe("abort");
	});
});

describe("windows", () => {
	it("ignores the settle seconds after a weight change and the ingest lag at the end", () => {
		const w = evaluationWindow(1_000_000, 1_100_000);
		expect(w.fromMs).toBe(1_000_000 + SLO_SETTLE_SEC * 1000);
		expect(w.toMs).toBeLessThan(1_100_000);
	});

	it("adds one observation period per extension to the deadline", () => {
		expect(stepDeadlineMs(0, 120, 0)).toBe(120_000);
		expect(stepDeadlineMs(0, 120, 2)).toBe(360_000);
	});
});

describe("policy", () => {
	const base = (over: Record<string, unknown> = {}) =>
		ServiceSpecSchema.parse({
			source: { type: "image", image: "nginx:1.27.2" },
			nodeId: "node_1",
			ports: [{ container: 80 }],
			domains: [{ host: "shop.example.com", port: 80 }],
			strategy: { type: "canary", slo: {} },
			...over,
		});
	const codes = (spec: ReturnType<typeof base>) =>
		evaluateServiceSpecPolicy(spec).map((v) => v.code);

	it("accepts a canary with a domain and names the field for each problem", () => {
		expect(codes(base())).not.toContain("SLO_REQUIRES_DOMAIN");
		expect(codes(base({ domains: [] }))).toContain("SLO_REQUIRES_DOMAIN");
		expect(codes(base({ replicas: 0 }))).toContain("SLO_REQUIRES_REPLICAS");
		expect(codes(base({ volumes: [{ name: "d", mountPath: "/data", sizeGiB: 1 }] }))).toContain(
			"SLO_VOLUMES",
		);
		const v = evaluateServiceSpecPolicy(base({ domains: [] })).find(
			(x) => x.code === "SLO_REQUIRES_DOMAIN",
		);
		expect(v?.path).toBe("strategy.slo");
	});

	it("keeps the time-gated canary valid without slo", () => {
		expect(codes(base({ strategy: { type: "canary" } })).some((c) => c.startsWith("SLO_"))).toBe(
			false,
		);
	});
});
