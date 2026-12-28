import { describe, expect, it } from "vitest";
import { evaluateServiceSpecPolicy } from "../src/policy";
import {
	awakeFloor,
	canSleep,
	effectiveMaxReplicas,
	isScalable,
	ScalingSchema,
	wakeReplicas,
} from "../src/scaling";
import { ServiceSpecSchema } from "../src/spec";

const spec = (over: Record<string, unknown> = {}) =>
	ServiceSpecSchema.parse({
		source: { type: "image", image: "nginx:1.27.2" },
		nodeId: "node_1",
		ports: [{ container: 80 }],
		domains: [{ host: "app.example.com", port: 80 }],
		...over,
	});

const codes = (s: ReturnType<typeof spec>, ctx = {}) =>
	evaluateServiceSpecPolicy(s, ctx).map((v) => v.code);

describe("scaling schema", () => {
	it("is absent by default, so existing specs are unchanged", () => {
		expect(spec().scaling).toBeUndefined();
		expect(isScalable(spec().scaling)).toBe(false);
	});

	it("fills the documented defaults", () => {
		const s = ScalingSchema.parse({ mode: "auto", target: { cpuPercent: 70 } });
		expect(s).toMatchObject({
			mode: "auto",
			minReplicas: 1,
			scaleUpCooldownSec: 60,
			scaleDownCooldownSec: 300,
			sleep: { enabled: false, idleMinutes: 30, wakeTimeoutSec: 30, confirmVolumes: false },
		});
		expect(s.maxReplicas).toBeUndefined();
	});

	it("needs a target in auto mode, and a minimum that is not above the maximum", () => {
		expect(ScalingSchema.safeParse({ mode: "auto" }).success).toBe(false);
		expect(
			ScalingSchema.safeParse({
				mode: "auto",
				target: { cpuPercent: 70 },
				minReplicas: 5,
				maxReplicas: 2,
			}).success,
		).toBe(false);
		expect(ScalingSchema.safeParse({ mode: "fixed" }).success).toBe(true);
	});

	it("rejects an idle time under five minutes and out-of-range targets", () => {
		expect(ScalingSchema.safeParse({ sleep: { enabled: true, idleMinutes: 4 } }).success).toBe(
			false,
		);
		expect(ScalingSchema.safeParse({ sleep: { enabled: true, idleMinutes: 5 } }).success).toBe(
			true,
		);
		expect(ScalingSchema.safeParse({ mode: "auto", target: { cpuPercent: 5 } }).success).toBe(
			false,
		);
		expect(ScalingSchema.safeParse({ mode: "auto", target: { cpuPercent: 99 } }).success).toBe(
			false,
		);
	});

	it("helpers: floor, wake count and ceiling", () => {
		const auto = ScalingSchema.parse({ mode: "auto", minReplicas: 0, target: { cpuPercent: 60 } });
		expect(awakeFloor(auto)).toBe(1);
		expect(wakeReplicas(auto, 3)).toBe(1);
		const fixed = ScalingSchema.parse({ sleep: { enabled: true } });
		expect(wakeReplicas(fixed, 3)).toBe(3);
		expect(canSleep(fixed)).toBe(true);
		expect(effectiveMaxReplicas(auto, 8)).toBe(8);
		expect(effectiveMaxReplicas(auto)).toBe(50);
		expect(effectiveMaxReplicas({ ...auto, maxReplicas: 4 }, 8)).toBe(4);
	});
});

describe("scaling policy", () => {
	it("accepts autoscaling between bounds on a public service", () => {
		const s = spec({
			replicas: 2,
			scaling: { mode: "auto", minReplicas: 1, maxReplicas: 6, target: { cpuPercent: 70 } },
		});
		expect(codes(s, { maxReplicas: 10 })).toEqual([]);
	});

	it("refuses a maximum over the organization limit, naming the field", () => {
		const s = spec({
			scaling: { mode: "auto", maxReplicas: 20, target: { cpuPercent: 70 } },
		});
		const v = evaluateServiceSpecPolicy(s, { maxReplicas: 10 }).find(
			(x) => x.code === "SCALING_MAX_EXCEEDED",
		);
		expect(v?.path).toBe("scaling.maxReplicas");
		expect(v?.severity).toBe("error");
	});

	it("keeps the initial count inside the bounds and above zero", () => {
		expect(
			codes(
				spec({
					replicas: 8,
					scaling: { mode: "auto", maxReplicas: 4, target: { cpuPercent: 70 } },
				}),
			),
		).toContain("SCALING_REPLICAS_ABOVE_MAX");
		expect(
			codes(
				spec({
					replicas: 1,
					scaling: { mode: "auto", minReplicas: 3, target: { cpuPercent: 70 } },
				}),
			),
		).toContain("SCALING_REPLICAS_BELOW_MIN");
		expect(codes(spec({ replicas: 0, scaling: { sleep: { enabled: true } } }))).toContain(
			"SCALING_REPLICAS_ZERO",
		);
	});

	it("a minimum of zero needs sleep", () => {
		const s = spec({
			scaling: { mode: "auto", minReplicas: 0, target: { cpuPercent: 70 } },
		});
		expect(codes(s)).toContain("SCALING_MIN_ZERO_NEEDS_SLEEP");
		const withSleep = spec({
			scaling: {
				mode: "auto",
				minReplicas: 0,
				target: { cpuPercent: 70 },
				sleep: { enabled: true },
			},
		});
		expect(codes(withSleep)).not.toContain("SCALING_MIN_ZERO_NEEDS_SLEEP");
	});

	it("sleep needs a public domain", () => {
		expect(codes(spec({ domains: [], scaling: { sleep: { enabled: true } } }))).toContain(
			"SLEEP_REQUIRES_DOMAIN",
		);
		expect(codes(spec({ exposure: "internal", scaling: { sleep: { enabled: true } } }))).toContain(
			"SLEEP_REQUIRES_DOMAIN",
		);
	});

	it("sleep refuses published ports, whatever the policy says about publishing", () => {
		const s = spec({
			ports: [{ container: 80 }, { container: 5432, publish: { hostPort: 15432 } }],
			scaling: { sleep: { enabled: true } },
		});
		expect(codes(s, { allowPublishedPorts: true })).toContain("SLEEP_PUBLISHED_PORTS");
	});

	it("sleep with volumes needs the user's confirmation", () => {
		const volumes = [{ name: "data", mountPath: "/data" }];
		expect(codes(spec({ volumes, scaling: { sleep: { enabled: true } } }))).toContain(
			"SLEEP_VOLUMES_UNCONFIRMED",
		);
		const confirmed = spec({
			volumes,
			scaling: { sleep: { enabled: true, confirmVolumes: true } },
		});
		expect(codes(confirmed)).not.toContain("SLEEP_VOLUMES_UNCONFIRMED");
	});

	it("a database cannot sleep", () => {
		const s = spec({
			database: { engine: "postgres", version: "17", databaseName: "app", username: "app" },
			scaling: { sleep: { enabled: true } },
		});
		expect(codes(s)).toContain("SLEEP_DATABASE");
	});

	it("warns, without blocking, when a sleeping service has no health check", () => {
		const v = evaluateServiceSpecPolicy(spec({ scaling: { sleep: { enabled: true } } })).find(
			(x) => x.code === "SLEEP_NO_HEALTH_CHECK",
		);
		expect(v?.severity).toBe("warn");
	});

	it("does not look at services without scaling", () => {
		expect(codes(spec({ replicas: 3 }))).toEqual([]);
	});
});
