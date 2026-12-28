import { AppError } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { MIN_INTERVAL_MS, nextRunAfter, validateCron } from "./cron";

const from = new Date("2026-03-10T10:00:00Z");

describe("validateCron", () => {
	it.each([
		"0 3 * * *",
		"*/5 * * * *",
		"@daily",
		"@weekly",
		"30 2 * * 1-5",
		"0 */6 * * *",
		"15 4 1 * *",
	])("accepts %s and returns it trimmed", (expression) => {
		expect(validateCron(` ${expression} `, from)).toBe(expression);
	});

	it.each([
		["", "five-field"],
		["nonsense", "five-field"],
		["* * * * * *", "five-field"],
		["0 0 3 * * *", "five-field"],
		["0 3 * *", "five-field"],
		["61 * * * *", "valid cron"],
		["0 25 * * *", "valid cron"],
		["0 3 32 * *", "valid cron"],
	])("rejects %j", (expression, reason) => {
		expect(() => validateCron(expression, from)).toThrow(AppError);
		expect(() => validateCron(expression, from)).toThrow(new RegExp(reason));
	});

	it("refuses schedules that can fire more often than every five minutes, even irregular ones", () => {
		for (const expression of ["* * * * *", "*/4 * * * *", "0,3 * * * *", "*/2 * * * *"]) {
			expect(() => validateCron(expression, from), expression).toThrow(
				/more often than every 5 minutes/,
			);
		}
		expect(MIN_INTERVAL_MS).toBe(300_000);
	});

	it("refuses an expression that never fires", () => {
		expect(() => validateCron("0 0 31 2 *", from)).toThrow(AppError);
	});
});

describe("nextRunAfter", () => {
	it("evaluates in UTC and is strictly after the given time", () => {
		expect(nextRunAfter("0 3 * * *", from)?.toISOString()).toBe("2026-03-11T03:00:00.000Z");
		expect(nextRunAfter("0 10 * * *", from)?.toISOString()).toBe("2026-03-11T10:00:00.000Z");
		expect(nextRunAfter("*/15 * * * *", from)?.toISOString()).toBe("2026-03-10T10:15:00.000Z");
	});

	it("understands aliases and weekdays", () => {
		expect(nextRunAfter("@daily", from)?.toISOString()).toBe("2026-03-11T00:00:00.000Z");
		// 2026-03-10 is a Tuesday; Monday is next on the 16th.
		expect(nextRunAfter("0 8 * * 1", from)?.toISOString()).toBe("2026-03-16T08:00:00.000Z");
	});

	it("throws for an expression that is not valid", () => {
		expect(() => nextRunAfter("garbage", from)).toThrow(AppError);
	});
});
