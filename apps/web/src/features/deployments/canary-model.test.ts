import { describe, expect, it } from "vitest";
import { countdownText, rateText, thresholdBar, verdictLabel, verdictTone } from "./canary-model";

describe("thresholdBar", () => {
	it("is empty without a value", () => {
		expect(thresholdBar(null, 2)).toMatchObject({ fill: 0, over: false });
	});

	it("keeps the limit on the scale and marks a value past it", () => {
		const within = thresholdBar(1, 2);
		expect(within.over).toBe(false);
		expect(within.limit).toBeCloseTo(2 / 3);
		const past = thresholdBar(4, 2);
		expect(past.over).toBe(true);
		expect(past.fill).toBe(1);
		expect(past.limit).toBeCloseTo(0.5);
	});

	it("has no mark when no limit is set", () => {
		expect(thresholdBar(120, undefined)).toEqual({ fill: 1, limit: null, over: false });
	});
});

describe("labels", () => {
	it("names verdicts and colours them", () => {
		expect(verdictLabel("insufficient_rollback")).toMatch(/too little traffic/);
		expect(verdictTone("pass")).toBe("good");
		expect(verdictTone("extended")).toBe("warn");
		expect(verdictTone("breach")).toBe("bad");
	});

	it("formats countdowns and rates", () => {
		expect(countdownText(80)).toBe("1m 20s");
		expect(countdownText(-5)).toBe("0s");
		expect(countdownText(null)).toBe("");
		expect(rateText(null)).toBe("no data");
		expect(rateText(2.456)).toBe("2.46%");
	});
});
