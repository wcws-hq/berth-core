import { describe, expect, it } from "vitest";
import {
	EMPTY_FILTERS,
	mergeRecords,
	type PlatformRecord,
	recentRequestIds,
	recordsToLines,
	toLogInput,
} from "./platform-logs-model";

const rec = (over: Partial<PlatformRecord> = {}): PlatformRecord => ({
	time: 1000,
	level: "info",
	module: "api",
	msg: "hello",
	...over,
});

describe("toLogInput", () => {
	it("drops unset filters and trims", () => {
		expect(toLogInput(EMPTY_FILTERS)).toEqual({});
		expect(
			toLogInput({ level: "warn", module: "auth", requestId: " req_1 ", search: " boom " }),
		).toEqual({
			level: "warn",
			module: "auth",
			requestId: "req_1",
			search: "boom",
		});
	});
});

describe("mergeRecords", () => {
	it("skips duplicates and does not mutate", () => {
		const base = [rec()];
		const merged = mergeRecords(base, [rec(), rec({ time: 1001, msg: "next" })]);
		expect(merged.map((r) => r.msg)).toEqual(["hello", "next"]);
		expect(base).toHaveLength(1);
	});

	it("keeps only the newest records beyond the cap", () => {
		const merged = mergeRecords(
			[rec({ time: 1, msg: "a" }), rec({ time: 2, msg: "b" })],
			[rec({ time: 3, msg: "c" })],
			2,
		);
		expect(merged.map((r) => r.msg)).toEqual(["b", "c"]);
	});
});

describe("lines", () => {
	it("marks errors as stderr and keeps the message and extras", () => {
		const lines = recordsToLines([rec({ level: "error", msg: "failed", requestId: "req_9" })]);
		expect(lines[0]?.stream).toBe("stderr");
		expect(lines[0]?.text).toContain("failed");
		expect(lines[0]?.text).toContain("requestId=req_9");
	});

	it("lists recent request ids newest first without repeats", () => {
		const ids = recentRequestIds([
			rec({ requestId: "a" }),
			rec({ time: 1001, requestId: "b" }),
			rec({ time: 1002, requestId: "a" }),
			rec({ time: 1003 }),
		]);
		expect(ids).toEqual(["a", "b"]);
	});
});
