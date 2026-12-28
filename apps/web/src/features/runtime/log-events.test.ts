import { logSince } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	appendLogChunks,
	applicableClear,
	countNewEvents,
	downloadName,
	filterEvents,
	formatClearTime,
	formatEventTime,
	highlightEvents,
	INITIAL_EVENT_STATE,
	type LogChunk,
	type LogEvent,
	parseTimestamp,
	toPlainText,
	withPending,
} from "./log-events";

const NOW = Date.parse("2026-11-16T22:00:00.000Z");
const out = (data: string): LogChunk => ({ channel: "stdout", data });
const err = (data: string): LogChunk => ({ channel: "stderr", data });
const feed = (chunks: LogChunk[], limit = 100) =>
	appendLogChunks(INITIAL_EVENT_STATE, chunks, NOW, limit);
const event = (over: Partial<LogEvent> & Pick<LogEvent, "id">): LogEvent => ({
	time: NOW,
	level: "info",
	stream: "stdout",
	text: "x",
	...over,
});

describe("parseTimestamp", () => {
	it("takes the engine's RFC 3339 timestamp off the front and keeps the rest", () => {
		expect(parseTimestamp("2026-11-16T17:18:13.123456789Z listening on :80")).toEqual({
			time: Date.parse("2026-11-16T17:18:13.123Z"),
			rest: "listening on :80",
		});
	});

	it("reads zones and missing fractions", () => {
		expect(parseTimestamp("2026-11-16T17:18:13Z ok").time).toBe(Date.parse("2026-11-16T17:18:13Z"));
		expect(parseTimestamp("2026-11-16T17:18:13.5+02:00 ok").time).toBe(
			Date.parse("2026-11-16T15:18:13.500Z"),
		);
	});

	it("keeps the replica label the agent puts after the timestamp", () => {
		expect(parseTimestamp("2026-11-16T17:18:13.000Z [replica-1] hello").rest).toBe(
			"[replica-1] hello",
		);
	});

	it("leaves a line without a leading timestamp alone, whatever else it holds", () => {
		expect(parseTimestamp("hello 2026-11-16T17:18:13Z")).toEqual({
			time: null,
			rest: "hello 2026-11-16T17:18:13Z",
		});
		expect(parseTimestamp("2026-11-16T17:18:13Zjunk")).toEqual({
			time: null,
			rest: "2026-11-16T17:18:13Zjunk",
		});
		expect(parseTimestamp("2026-13-45T99:99:99Z nope").time).toBeNull();
	});
});

describe("appendLogChunks", () => {
	it("uses the engine's time, strips it from the message and detects the level", () => {
		const { events } = feed([
			out("2026-11-16T17:18:13.123Z INFO started\r\n2026-11-16T17:18:14.000Z ERROR failed\n"),
		]);
		expect(events.map((e) => [e.time, e.level, e.text])).toEqual([
			[Date.parse("2026-11-16T17:18:13.123Z"), "info", "INFO started"],
			[Date.parse("2026-11-16T17:18:14.000Z"), "error", "ERROR failed"],
		]);
	});

	it("falls back to arrival time, silently, when the node sent no timestamps", () => {
		const { events } = feed([out("plain line\n")]);
		expect(events).toMatchObject([{ time: NOW, text: "plain line", level: "info" }]);
	});

	it("joins a line that arrives in two chunks", () => {
		const half = feed([out("2026-11-16T17:18:13Z list")]);
		expect(half.events).toEqual([]);
		const done = appendLogChunks(half, [out("ening\n")], NOW, 100);
		expect(done.events.map((e) => e.text)).toEqual(["listening"]);
	});

	it("takes stderr for an error unless the text says otherwise", () => {
		const { events } = feed([err("oops\n"), err("WARN careful\n")]);
		expect(events.map((e) => [e.stream, e.level])).toEqual([
			["stderr", "error"],
			["stderr", "warning"],
		]);
	});

	it("attaches stack frames and continuation lines to the error above instead of making rows", () => {
		const { events } = feed([
			out("2026-11-16T17:18:13Z ERROR unhandled\n"),
			out("2026-11-16T17:18:13Z TypeError: x is not a function\n"),
			out("2026-11-16T17:18:13Z     at run (/app/a.js:1:1)\n"),
			out("2026-11-16T17:18:13Z     at main (/app/a.js:2:2)\n"),
			out("2026-11-16T17:18:15Z INFO recovered\n"),
		]);
		expect(events).toHaveLength(2);
		expect(events[0]?.text).toBe(
			"ERROR unhandled\nTypeError: x is not a function\n    at run (/app/a.js:1:1)\n    at main (/app/a.js:2:2)",
		);
		expect(events[1]).toMatchObject({ level: "info", text: "INFO recovered" });
	});

	it("drops blank lines and keeps repeated lines as separate rows", () => {
		const { events } = feed([out("same\n\n   \nsame\nsame\n")]);
		expect(events.map((e) => e.text)).toEqual(["same", "same", "same"]);
	});

	it("keeps the newest events when over the limit, dropping the oldest first", () => {
		const lines = Array.from({ length: 12 }, (_, i) => `line ${i}\n`).join("");
		const { events } = feed([out(lines)], 5);
		expect(events.map((e) => e.text)).toEqual(["line 7", "line 8", "line 9", "line 10", "line 11"]);
		// Ids keep counting, so a row never changes identity.
		expect(events[0]?.id).toBe(8);
	});

	it("holds exactly the largest limit, 5000 events, and drops the oldest first", () => {
		const lines = Array.from({ length: 6000 }, (_, i) => `line ${i}\n`).join("");
		const { events } = feed([out(lines)], 5000);
		expect(events).toHaveLength(5000);
		expect(events[0]?.text).toBe("line 1000");
		expect(events.at(-1)?.text).toBe("line 5999");
	});

	it("returns the same state when nothing changed", () => {
		expect(appendLogChunks(INITIAL_EVENT_STATE, [], NOW, 10)).toBe(INITIAL_EVENT_STATE);
	});

	it("shows text still waiting for its newline", () => {
		const state = feed([out("done\n"), out("2026-11-16T17:18:13Z login: ")]);
		expect(withPending(state, NOW).map((e) => e.text)).toEqual(["done", "login: "]);
		expect(withPending(feed([out("done\n")]), NOW)).toHaveLength(1);
	});
});

describe("time range", () => {
	it("maps each range to the engine's since, in unix seconds", () => {
		const nowSec = Math.floor(NOW / 1000);
		expect(logSince(undefined, NOW)).toBeUndefined();
		expect(logSince("5m", NOW)).toBe(nowSec - 300);
		expect(logSince("30m", NOW)).toBe(nowSec - 1800);
		expect(logSince("1h", NOW)).toBe(nowSec - 3600);
		expect(logSince("6h", NOW)).toBe(nowSec - 21_600);
		expect(logSince("24h", NOW)).toBe(nowSec - 86_400);
	});

	it("never goes below zero", () => {
		expect(logSince("24h", 1000)).toBe(0);
	});
});

describe("filterEvents and highlightEvents", () => {
	const events = [
		event({ id: 1, text: "GET /health 200", level: "info" }),
		event({ id: 2, text: "ERROR Database down", level: "error" }),
		event({ id: 3, text: "\u001b[31mdatabase\u001b[0m retry, DATABASE again", level: "warning" }),
		event({ id: 4, text: "cache miss", level: "debug" }),
	];

	it("filters by level and by search, case-insensitively, on the visible text", () => {
		expect(filterEvents(events, { level: "all", query: "" })).toHaveLength(4);
		expect(filterEvents(events, { level: "error", query: "" }).map((e) => e.id)).toEqual([2]);
		expect(filterEvents(events, { level: "all", query: "DATABASE" }).map((e) => e.id)).toEqual([
			2, 3,
		]);
		expect(filterEvents(events, { level: "warning", query: "database" }).map((e) => e.id)).toEqual([
			3,
		]);
		expect(filterEvents(events, { level: "info", query: "database" })).toEqual([]);
		expect(filterEvents(events, { level: "all", query: "[31m" })).toEqual([]);
		expect(filterEvents(events, { level: "all", query: "  health " }).map((e) => e.id)).toEqual([
			1,
		]);
	});

	it("counts matches and says where they are, ignoring colour codes", () => {
		const shown = filterEvents(events, { level: "all", query: "database" });
		const h = highlightEvents(shown, "database");
		expect(h.count).toBe(3);
		expect(h.byIndex.get(0)).toEqual([{ start: 6, end: 14, matchIndex: 0 }]);
		expect(h.byIndex.get(1)?.map((r) => [r.start, r.end, r.matchIndex])).toEqual([
			[0, 8, 1],
			[16, 24, 2],
		]);
		expect(highlightEvents(shown, "  ")).toEqual({ count: 0, byIndex: new Map() });
	});
});

describe("pause", () => {
	it("counts what arrived after the last event that was on screen", () => {
		const frozen = [event({ id: 1 }), event({ id: 2 })];
		const live = [event({ id: 1 }), event({ id: 2 }), event({ id: 3 }), event({ id: 4 })];
		expect(countNewEvents(frozen, live)).toBe(2);
		expect(countNewEvents(frozen, frozen)).toBe(0);
		expect(countNewEvents([], live)).toBe(4);
	});

	it("is not fooled by the buffer dropping its oldest events meanwhile", () => {
		const frozen = [event({ id: 5 }), event({ id: 6 })];
		const live = [event({ id: 6 }), event({ id: 7 })];
		expect(countNewEvents(frozen, live)).toBe(1);
	});
});

describe("copy and download text", () => {
	it("writes one entry per event with its time and level, colour codes removed", () => {
		const text = toPlainText([
			event({ id: 1, time: Date.parse("2026-11-16T17:18:13.123Z"), text: "listening" }),
			event({
				id: 2,
				time: Date.parse("2026-11-16T17:18:14.000Z"),
				level: "error",
				text: "\u001b[31mboom\u001b[0m\n    at x",
			}),
		]);
		expect(text).toBe(
			"2026-11-16T17:18:13.123Z [info] listening\n2026-11-16T17:18:14.000Z [error] boom\n    at x",
		);
		expect(toPlainText([])).toBe("");
	});

	it("names the file service, container and UTC time, and keeps odd characters out", () => {
		const at = new Date("2026-11-16T22:18:13.456Z");
		expect(downloadName("web", "web-1", at)).toBe("web-web-1-20261116-221813.log");
		expect(downloadName("my app/prod", "../etc passwd", at)).toBe(
			"my-app-prod-etc-passwd-20261116-221813.log",
		);
		expect(downloadName("", "", at)).toBe("service-all-20261116-221813.log");
	});
});

describe("formatEventTime", () => {
	const time = Date.parse("2026-11-16T22:18:13.000Z");

	it("writes date and time with seconds in the viewer's locale and zone", () => {
		expect(formatEventTime(time, "en-US", "America/New_York")).toBe("11/16/26, 05:18:13 PM");
		expect(formatEventTime(time, "en-GB", "UTC")).toBe("16/11/26, 22:18:13");
		expect(formatEventTime(time, "en-US", "Asia/Tokyo")).toBe("11/17/26, 07:18:13 AM");
	});

	it("follows the browser's own locale and zone when none is given", () => {
		expect(formatEventTime(time)).toMatch(/\d{2}.*\d{2}:\d{2}:\d{2}/);
	});
});

describe("clear markers", () => {
	const markers = {
		service: { clearedAt: "2026-11-16T10:00:00.000Z", clearedBy: "Ada" },
		containers: [
			{ containerId: "c1", clearedAt: "2026-11-16T11:00:00.000Z", clearedBy: "Grace" },
			{ containerId: "c2", clearedAt: "2026-11-16T09:00:00.000Z", clearedBy: "Linus" },
		],
	};

	it("applies the later of the service's clear and the chosen container's", () => {
		expect(applicableClear(markers, undefined)?.clearedBy).toBe("Ada");
		expect(applicableClear(markers, "c1")?.clearedBy).toBe("Grace");
		expect(applicableClear(markers, "c2")?.clearedBy).toBe("Ada");
		expect(applicableClear(markers, "c3")?.clearedBy).toBe("Ada");
	});

	it("is nothing when nothing was cleared", () => {
		expect(applicableClear(undefined, "c1")).toBeNull();
		expect(applicableClear({ service: null, containers: [] }, undefined)).toBeNull();
	});

	it("writes the time of a clear made today as a clock time, an older one with its date", () => {
		const now = Date.parse("2026-11-16T20:00:00Z");
		expect(formatClearTime("2026-11-16T14:41:00Z", now, "en-US", "America/New_York")).toBe(
			"9:41 AM",
		);
		expect(formatClearTime("2026-11-15T14:41:00Z", now, "en-US", "America/New_York")).toBe(
			"11/15/26, 9:41 AM",
		);
	});
});
