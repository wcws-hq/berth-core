import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installCrashHandlers } from "../src";

describe("installCrashHandlers", () => {
	it("logs an uncaught exception once with its origin, flushes and exits non-zero", () => {
		const proc = new EventEmitter();
		const log = { fatal: vi.fn() };
		const exit = vi.fn();
		const flush = vi.fn();
		installCrashHandlers({ log, exit, flush, process: proc });
		const err = new Error("kaboom");
		proc.emit("uncaughtException", err, "uncaughtException");
		proc.emit("unhandledRejection", new Error("second"));
		expect(log.fatal).toHaveBeenCalledExactlyOnceWith(
			{ err, origin: "uncaughtException" },
			expect.any(String),
		);
		expect(flush).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledExactlyOnceWith(1);
	});

	it("treats an unhandled rejection the same way and can be uninstalled", () => {
		const proc = new EventEmitter();
		const log = { fatal: vi.fn() };
		const exit = vi.fn();
		const uninstall = installCrashHandlers({ log, exit, flush: () => {}, process: proc });
		expect(proc.listenerCount("unhandledRejection")).toBe(1);
		proc.emit("unhandledRejection", "plain string reason");
		expect(log.fatal).toHaveBeenCalledWith(
			{ err: "plain string reason", origin: "unhandledRejection" },
			expect.any(String),
		);
		expect(exit).toHaveBeenCalledWith(1);
		uninstall();
		expect(proc.listenerCount("unhandledRejection")).toBe(0);
		expect(proc.listenerCount("uncaughtException")).toBe(0);
	});
});
