import { describe, expect, it } from "vitest";
import { continuesEvent, detectLevel, type LogLevel } from "./log-level";

const ESC = "\u001b";

describe("detectLevel", () => {
	it("reads level, severity and lvl of a JSON line, as words or pino numbers", () => {
		expect(detectLevel('{"level":"warn","msg":"slow"}')).toBe("warning");
		expect(detectLevel('{"severity":"ERROR","message":"x"}')).toBe("error");
		expect(detectLevel('{"lvl":"debug"}')).toBe("debug");
		expect(detectLevel('{"level":50,"msg":"boom"}')).toBe("error");
		expect(detectLevel('{"level":30,"msg":"hi"}')).toBe("info");
		expect(detectLevel('{"level":20}')).toBe("debug");
	});

	it("ignores a JSON line without a level and falls back to the other evidence", () => {
		expect(detectLevel('{"msg":"hello"}')).toBe("info");
		expect(detectLevel('{"msg":"hello"}', "stderr")).toBe("error");
		expect(detectLevel('{"msg":"ERROR: disk full"}')).toBe("error");
		expect(detectLevel("{not json}")).toBe("info");
	});

	it("reads logfmt level=", () => {
		expect(detectLevel('time=2026-11-16T10:00:00Z level=warn msg="slow query"')).toBe("warning");
		expect(detectLevel("ts=1 lvl=error msg=boom")).toBe("error");
		expect(detectLevel('level="debug" msg=x')).toBe("debug");
		expect(detectLevel("level=info msg=ok")).toBe("info");
	});

	it("reads upper-case level words anywhere and level words of any case at the start", () => {
		expect(detectLevel("2026-11-16 10:00:00 ERROR database unreachable")).toBe("error");
		expect(detectLevel("[WARN] cache is cold")).toBe("warning");
		expect(detectLevel("FATAL: out of memory")).toBe("error");
		expect(detectLevel("ERR connection reset")).toBe("error");
		expect(detectLevel("INFO listening on :80")).toBe("info");
		expect(detectLevel("DEBUG cache miss")).toBe("debug");
		expect(detectLevel("TRACE entering handler")).toBe("debug");
		expect(detectLevel("error: cannot open file")).toBe("error");
		expect(detectLevel("Warning - deprecated flag")).toBe("warning");
		expect(detectLevel("panic: runtime error: index out of range")).toBe("error");
	});

	it("reads glog prefixes", () => {
		expect(detectLevel("E1116 10:00:00.123456 1 main.go:10] failed")).toBe("error");
		expect(detectLevel("W1116 10:00:00.123456 1 main.go:10] slow")).toBe("warning");
		expect(detectLevel("I1116 10:00:00.123456 1 main.go:10] ok")).toBe("info");
	});

	it("does not take words that merely contain a level word", () => {
		expect(detectLevel("terror in the streets")).toBe("info");
		expect(detectLevel("Interference on the line")).toBe("info");
		expect(detectLevel("informational banner")).toBe("info");
		expect(detectLevel("debugger attached")).toBe("info");
		expect(detectLevel("user_error_count=3 total=9")).toBe("info");
	});

	it("never takes an HTTP status code for a level", () => {
		expect(detectLevel('10.0.0.1 - "GET /missing HTTP/1.1" 404 153')).toBe("info");
		expect(detectLevel('10.0.0.1 - "POST /api HTTP/1.1" 500 12')).toBe("info");
		expect(detectLevel("status=503 path=/health")).toBe("info");
	});

	it("takes stderr for an error only when the text has no other level word", () => {
		expect(detectLevel("something odd happened", "stderr")).toBe("error");
		expect(detectLevel("INFO starting up", "stderr")).toBe("info");
		expect(detectLevel("WARN low disk", "stderr")).toBe("warning");
		expect(detectLevel("something odd happened", "stdout")).toBe("info");
	});

	it("looks at the text, not at colour codes around it", () => {
		expect(detectLevel(`${ESC}[31mERROR${ESC}[0m boom`)).toBe("error");
		expect(detectLevel(`${ESC}[32mhealthy${ESC}[0m`)).toBe("info");
	});
});

describe("continuesEvent", () => {
	const after = (level: LogLevel, channel: "stdout" | "stderr" = "stdout") => ({ level, channel });

	it("never continues when there is nothing above, and never joins blank lines", () => {
		expect(continuesEvent("  at x", "stdout", undefined)).toBe(false);
		expect(continuesEvent("", "stdout", after("error"))).toBe(false);
		expect(continuesEvent("   ", "stdout", after("error"))).toBe(false);
	});

	it("joins indented lines and stack frames to the line above, whatever its level", () => {
		expect(
			continuesEvent("    at Object.<anonymous> (/app/x.js:1:1)", "stdout", after("info")),
		).toBe(true);
		expect(continuesEvent("\tat com.acme.Main.run(Main.java:10)", "stdout", after("error"))).toBe(
			true,
		);
		expect(continuesEvent("Caused by: java.io.IOException", "stdout", after("error"))).toBe(true);
		expect(continuesEvent("... 12 more", "stdout", after("error"))).toBe(true);
		expect(continuesEvent("goroutine 1 [running]:", "stdout", after("error"))).toBe(true);
		expect(continuesEvent('  File "/app/main.py", line 3', "stdout", after("error"))).toBe(true);
		expect(continuesEvent("}", "stdout", after("error"))).toBe(true);
	});

	it("joins a line that does not start like a new event after an error or a warning", () => {
		expect(continuesEvent("TypeError: x is not a function", "stdout", after("error"))).toBe(true);
		expect(continuesEvent("connection refused", "stdout", after("warning"))).toBe(true);
	});

	it("starts a new event when the line looks like one", () => {
		const prev = after("error");
		expect(continuesEvent("2026-11-16 10:00:01 listening", "stdout", prev)).toBe(false);
		expect(continuesEvent("10:00:01 listening", "stdout", prev)).toBe(false);
		expect(continuesEvent("[info] recovered", "stdout", prev)).toBe(false);
		expect(continuesEvent('{"level":"info"}', "stdout", prev)).toBe(false);
		expect(continuesEvent("INFO recovered", "stdout", prev)).toBe(false);
		expect(continuesEvent("recovered, INFO", "stdout", prev)).toBe(false);
		expect(continuesEvent("I1116 10:00:00.1 1 a.go:1] ok", "stdout", prev)).toBe(false);
	});

	it("does not join an unindented plain line after an info line", () => {
		expect(continuesEvent("next line", "stdout", after("info"))).toBe(false);
		expect(continuesEvent("next line", "stdout", after("debug"))).toBe(false);
	});

	it("never joins across channels", () => {
		expect(continuesEvent("    at x", "stderr", after("error", "stdout"))).toBe(false);
		expect(continuesEvent("    at x", "stdout", after("error", "stderr"))).toBe(false);
		expect(continuesEvent("    at x", "stderr", after("error", "stderr"))).toBe(true);
	});
});
