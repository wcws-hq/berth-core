import { describe, expect, it, vi } from "vitest";
import { runShutdown } from "./lifecycle";

const quietLog = () => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	fatal: vi.fn(),
});

describe("runShutdown", () => {
	it("runs the steps in order and exits 0", async () => {
		const order: string[] = [];
		const exit = vi.fn();
		await runShutdown({
			steps: [
				{ name: "a", run: async () => void order.push("a") },
				{ name: "b", run: () => void order.push("b") },
			],
			timeoutMs: 1000,
			log: quietLog(),
			exit,
		});
		expect(order).toEqual(["a", "b"]);
		expect(exit).toHaveBeenCalledExactlyOnceWith(0);
	});

	it("logs a failing step, still runs the rest, and exits 1", async () => {
		const log = quietLog();
		const exit = vi.fn();
		const later = vi.fn();
		await runShutdown({
			steps: [
				{
					name: "broken",
					run: () => {
						throw new Error("boom");
					},
				},
				{ name: "later", run: later },
			],
			timeoutMs: 1000,
			log,
			exit,
		});
		expect(later).toHaveBeenCalled();
		expect(log.error).toHaveBeenCalledWith(
			expect.objectContaining({ step: "broken" }),
			"shutdown step failed",
		);
		expect(exit).toHaveBeenCalledExactlyOnceWith(1);
	});

	it("exits 1 at the deadline when a step hangs, naming the step", async () => {
		const log = quietLog();
		const exited = Promise.withResolvers<number>();
		void runShutdown({
			steps: [{ name: "stuck", run: () => new Promise<never>(() => {}) }],
			timeoutMs: 40,
			log,
			exit: (code) => exited.resolve(code),
		});
		expect(await exited.promise).toBe(1);
		expect(log.error).toHaveBeenCalledWith(
			expect.objectContaining({ step: "stuck", timeoutMs: 40 }),
			expect.stringContaining("timed out"),
		);
	});
});
