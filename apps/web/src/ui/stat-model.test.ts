import { describe, expect, it } from "vitest";
import { formatDelta, formatStatValue } from "./stat-model";

describe("formatDelta", () => {
	it("up is good by default", () => {
		expect(formatDelta({ value: 4.25 })).toEqual({
			direction: "up",
			tone: "success",
			text: "4.3%",
		});
	});
	it("down is bad by default", () => {
		expect(formatDelta({ value: -12 })).toEqual({ direction: "down", tone: "danger", text: "12%" });
	});
	it("honours goodWhen=down (latency, error rate)", () => {
		expect(formatDelta({ value: -18, unit: "ms", goodWhen: "down" })).toEqual({
			direction: "down",
			tone: "success",
			text: "18ms",
		});
		expect(formatDelta({ value: 2, goodWhen: "down" }).tone).toBe("danger");
	});
	it("zero is flat and muted regardless of goodWhen", () => {
		expect(formatDelta({ value: 0, goodWhen: "down" })).toEqual({
			direction: "flat",
			tone: "muted",
			text: "0%",
		});
	});
	it("groups thousands and allows an empty unit", () => {
		expect(formatDelta({ value: 1234.56, unit: "" }).text).toBe("1,234.6");
	});
});

describe("formatStatValue", () => {
	it("applies grouping, prefix and fixed decimals", () => {
		expect(formatStatValue(1284, undefined, "$")).toBe("$1,284");
		expect(formatStatValue(12, 2)).toBe("12.00");
		expect(formatStatValue(0.5)).toBe("0.5");
	});
});
