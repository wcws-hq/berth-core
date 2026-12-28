import { describe, expect, it } from "vitest";
import {
	BACKUP_CRON_POLICY,
	builderToCron,
	cronError,
	DEFAULT_BUILDER,
	describeCron,
	describeRetention,
	formatUtc,
	nextRuns,
	parseCron,
	toScheduleInput,
	validateScheduleForm,
} from "./cron-model";

const FROM = new Date("2026-03-10T10:00:00Z");

describe("builderToCron and parseCron", () => {
	it("round-trips every preset", () => {
		const builders = [
			{ ...DEFAULT_BUILDER, frequency: "hourly" as const, minute: 15 },
			{ ...DEFAULT_BUILDER, frequency: "daily" as const, hour: 3, minute: 5 },
			{ ...DEFAULT_BUILDER, frequency: "weekly" as const, weekday: 0, hour: 4, minute: 0 },
			{ ...DEFAULT_BUILDER, frequency: "monthly" as const, dayOfMonth: 15, hour: 1, minute: 45 },
		];
		for (const b of builders) {
			expect(parseCron(builderToCron(b))).toMatchObject(b);
		}
	});

	it("keeps an unrecognised expression as custom", () => {
		expect(parseCron("*/20 9-17 * * 1-5")).toMatchObject({
			frequency: "custom",
			custom: "*/20 9-17 * * 1-5",
		});
	});

	it("understands aliases", () => {
		expect(parseCron("@daily")).toMatchObject({ frequency: "daily", hour: 0, minute: 0 });
		expect(parseCron("@weekly")).toMatchObject({ frequency: "weekly", weekday: 0 });
	});
});

describe("describeCron", () => {
	it.each([
		["30 2 * * *", "Every day at 02:30 UTC"],
		["0 * * * *", "Every hour, on the hour"],
		["15 * * * *", "Every hour at minute 15"],
		["0 3 * * 1", "Every Monday at 03:00 UTC"],
		["0 3 * * 7", "Every Sunday at 03:00 UTC"],
		["0 3 * * 1-5", "Every weekday at 03:00 UTC"],
		["0 4 1 * *", "On the 1st of every month at 04:00 UTC"],
		["0 4 22 * *", "On the 22nd of every month at 04:00 UTC"],
		["0 4 13 * *", "On the 13th of every month at 04:00 UTC"],
		["30 2,14 * * *", "Every day at 02:30 and 14:30 UTC"],
		["*/10 * * * *", "Every 10 minutes"],
		["* * * * *", "Every minute"],
		["*/1 * * * *", "Every minute"],
		["*/5 * * * *", "Every 5 minutes"],
		["@daily", "Every day at 00:00 UTC"],
	])("%s reads as %s", (expression, text) => {
		expect(describeCron(expression)).toBe(text);
	});

	it("returns null for shapes it does not describe", () => {
		expect(describeCron("0 9 1 6 *")).toBeNull();
		expect(describeCron("nonsense")).toBeNull();
		expect(describeCron("*/0 * * * *")).toBeNull();
	});
});

describe("nextRuns", () => {
	it("evaluates in UTC", () => {
		expect(nextRuns("30 2 * * *", 2, FROM).map((d) => d.toISOString())).toEqual([
			"2026-03-11T02:30:00.000Z",
			"2026-03-12T02:30:00.000Z",
		]);
	});

	it("is empty for an invalid expression", () => {
		expect(nextRuns("61 * * * *", 3, FROM)).toEqual([]);
	});
});

describe("cronError", () => {
	it("accepts normal schedules", () => {
		expect(cronError("30 2 * * *", FROM)).toBeNull();
		expect(cronError("*/5 * * * *", FROM)).toBeNull();
	});

	it("refuses what the API refuses", () => {
		expect(cronError("", FROM)).toBeDefined();
		expect(cronError("* * * *", FROM)).toMatch(/five fields/);
		expect(cronError("* * * * *", FROM)).toMatch(/5 minutes/);
		expect(cronError("*/2 * * * *", FROM)).toMatch(/5 minutes/);
		expect(cronError("61 * * * *", FROM)).toMatch(/not a valid/);
	});
});

describe("cronError with a policy", () => {
	const schedules = { minIntervalMs: 60_000, noun: "Schedules" };

	it("keeps the backup default when no policy is given", () => {
		expect(cronError("* * * * *", FROM)).toBe(
			"Backups cannot be scheduled more often than every 5 minutes.",
		);
		expect(cronError("*/5 * * * *", FROM, BACKUP_CRON_POLICY)).toBeNull();
	});

	it("allows every minute when the minimum is one minute", () => {
		expect(cronError("* * * * *", FROM, schedules)).toBeNull();
		expect(cronError("*/2 * * * *", FROM, schedules)).toBeNull();
	});

	it("names the noun and the interval in the refusal", () => {
		const strict = { minIntervalMs: 15 * 60_000, noun: "Reports" };
		expect(cronError("*/10 * * * *", FROM, strict)).toBe(
			"Reports cannot be scheduled more often than every 15 minutes.",
		);
		expect(cronError("*/10 * * * *", FROM, { minIntervalMs: 120_000, noun: "Jobs" })).toBeNull();
		expect(cronError("* * * * *", FROM, { minIntervalMs: 120_000, noun: "Jobs" })).toBe(
			"Jobs cannot be scheduled more often than every 2 minutes.",
		);
	});

	it("still reports malformed expressions under any policy", () => {
		expect(cronError("* * * *", FROM, schedules)).toMatch(/five fields/);
		expect(cronError("61 * * * *", FROM, schedules)).toMatch(/not a valid/);
	});
});

describe("schedule form", () => {
	const values = {
		targetId: "bkp_1",
		cron: "0 3 * * *",
		retentionCount: "7",
		retentionDays: "",
		enabled: true,
	};

	it("accepts a complete form and builds the API input", () => {
		expect(validateScheduleForm(values)).toEqual({});
		expect(toScheduleInput(values)).toEqual({
			cron: "0 3 * * *",
			retentionCount: 7,
			retentionDays: null,
			enabled: true,
		});
		expect(toScheduleInput({ ...values, retentionDays: " 30 " }).retentionDays).toBe(30);
	});

	it("flags each bad field", () => {
		const errors = validateScheduleForm({
			targetId: "",
			cron: "* * * * *",
			retentionCount: "0",
			retentionDays: "abc",
			enabled: true,
		});
		expect(Object.keys(errors).sort()).toEqual([
			"cron",
			"retentionCount",
			"retentionDays",
			"targetId",
		]);
		expect(validateScheduleForm({ ...values, retentionCount: "366" }).retentionCount).toBeDefined();
	});
});

describe("describeRetention", () => {
	it("pluralises and mentions the age limit only when set", () => {
		expect(describeRetention(1, null)).toBe("Keeps the last 1 backup.");
		expect(describeRetention(7, 30)).toBe("Keeps the last 7 backups, and none older than 30 days.");
		expect(describeRetention(7, 1)).toBe("Keeps the last 7 backups, and none older than 1 day.");
	});
});

describe("formatUtc", () => {
	it("shows the instant in UTC whatever the machine zone is", () => {
		expect(formatUtc("2026-11-15T02:30:00.000Z")).toBe("15 Nov 2026, 02:30 UTC");
	});
});
