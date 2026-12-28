import { describe, expect, it } from "vitest";
import { findMatches, formatLogTimestamp, type LogLine, segmentSpans } from "./log-viewer-model";

const ESC = "\u001b";
const mk = (...texts: string[]): LogLine[] => texts.map((text, i) => ({ id: i, text }));

describe("findMatches", () => {
	it("returns nothing for an empty query or no lines", () => {
		expect(findMatches(mk("a"), "")).toEqual([]);
		expect(findMatches([], "a")).toEqual([]);
	});

	it("matches case-insensitively and reports every non-overlapping occurrence", () => {
		expect(findMatches(mk("Error: error ERROR", "fine"), "error")).toEqual([
			{ lineIndex: 0, start: 0, end: 5 },
			{ lineIndex: 0, start: 7, end: 12 },
			{ lineIndex: 0, start: 13, end: 18 },
		]);
		expect(findMatches(mk("aaaa"), "aa")).toEqual([
			{ lineIndex: 0, start: 0, end: 2 },
			{ lineIndex: 0, start: 2, end: 4 },
		]);
	});

	it("searches the stripped text so escape codes never match or shift offsets", () => {
		const text = `${ESC}[31mfail${ESC}[0m: m=1`;
		expect(findMatches(mk(text), "31m")).toEqual([]);
		expect(findMatches(mk(text), "fail: m")).toEqual([{ lineIndex: 0, start: 0, end: 7 }]);
		expect(findMatches(mk(text), "m=1")).toEqual([{ lineIndex: 0, start: 6, end: 9 }]);
	});

	it("keeps offsets aligned when lowercasing changes string length", () => {
		const matches = findMatches(mk("İx x"), "x");
		expect(matches.map((m) => [m.start, m.end])).toEqual([
			[1, 2],
			[3, 4],
		]);
	});

	it("treats the query literally, not as a regex", () => {
		expect(findMatches(mk("a.b axb", "(x)"), ".")).toEqual([{ lineIndex: 0, start: 1, end: 2 }]);
		expect(findMatches(mk("call(x)"), "(x)")).toEqual([{ lineIndex: 0, start: 4, end: 7 }]);
	});

	it("orders matches by line then position", () => {
		const m = findMatches(mk("x", "no", "x x"), "x");
		expect(m.map((v) => v.lineIndex)).toEqual([0, 2, 2]);
	});
});

describe("segmentSpans", () => {
	it("splits spans at highlight boundaries, including a match across two spans", () => {
		const spans = [{ text: "ab", fg: "red" }, { text: "cd" }];
		const segs = segmentSpans(spans, [{ start: 1, end: 3, matchIndex: 4 }]);
		expect(segs.map((s) => [s.text, s.matchIndex, s.offset])).toEqual([
			["a", undefined, 0],
			["b", 4, 1],
			["c", 4, 2],
			["d", undefined, 3],
		]);
		expect(segs[1]?.span.fg).toBe("red");
	});

	it("passes spans through untouched when there are no ranges", () => {
		expect(segmentSpans([{ text: "xy" }], []).map((s) => s.text)).toEqual(["xy"]);
	});
});

describe("formatLogTimestamp", () => {
	it("formats local time as HH:MM:SS.mmm for numbers, ISO strings and Dates", () => {
		const d = new Date(2026, 0, 2, 3, 4, 5, 6);
		expect(formatLogTimestamp(d)).toBe("03:04:05.006");
		expect(formatLogTimestamp(d.getTime())).toBe("03:04:05.006");
		expect(formatLogTimestamp(d.toISOString())).toBe("03:04:05.006");
	});

	it("returns null for missing or invalid timestamps", () => {
		expect(formatLogTimestamp(undefined)).toBeNull();
		expect(formatLogTimestamp("not a date")).toBeNull();
		expect(formatLogTimestamp(Number.NaN)).toBeNull();
	});
});
