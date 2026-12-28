import { AppError } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { Scheduler } from "../src/scheduler";
import { deferred, waitUntil } from "./helpers/fixtures";

describe("Scheduler", () => {
	it("runs operations sharing a key strictly in arrival order, even when an earlier one fails", async () => {
		const scheduler = new Scheduler({ maxConcurrent: 10, maxPending: 100 });
		const order: string[] = [];
		const gate = deferred();
		const first = scheduler.run({ key: "k", heavy: true }, async () => {
			order.push("first:start");
			await gate.promise;
			order.push("first:end");
			throw new Error("first failed");
		});
		const second = scheduler.run({ key: "k", heavy: true }, async () => {
			order.push("second");
			return 2;
		});
		await expect(Promise.race([second, Promise.resolve("pending")])).resolves.toBe("pending");
		gate.resolve();
		await expect(first).rejects.toThrow("first failed");
		await expect(second).resolves.toBe(2);
		expect(order).toEqual(["first:start", "first:end", "second"]);
	});

	it("does not serialise different keys or keyless work", async () => {
		const scheduler = new Scheduler({ maxConcurrent: 10, maxPending: 100 });
		const running: string[] = [];
		const gate = deferred();
		const body = (name: string) => async () => {
			running.push(name);
			await gate.promise;
		};
		const all = [
			scheduler.run({ key: "a", heavy: true }, body("a")),
			scheduler.run({ key: "b", heavy: true }, body("b")),
			scheduler.run({ key: null, heavy: false }, body("c")),
			scheduler.run({ key: null, heavy: false }, body("d")),
		];
		await waitUntil(() => running.length === 4, "all four to run together");
		gate.resolve();
		await Promise.all(all);
	});

	it("caps heavy concurrency and lets light work bypass the cap", async () => {
		const scheduler = new Scheduler({ maxConcurrent: 1, maxPending: 100 });
		const running: string[] = [];
		const gate = deferred();
		const heavy = (name: string) =>
			scheduler.run({ key: null, heavy: true }, async () => {
				running.push(name);
				await gate.promise;
			});
		const a = heavy("a");
		const b = heavy("b");
		const light = scheduler.run({ key: null, heavy: false }, async () => running.push("light"));
		await light;
		await waitUntil(() => running.includes("a"), "the first heavy operation to start");
		expect([...running].sort()).toEqual(["a", "light"]);
		gate.resolve();
		await Promise.all([a, b]);
		expect([...running].sort()).toEqual(["a", "b", "light"]);
		expect(running.indexOf("a")).toBeLessThan(running.indexOf("b"));
	});

	it("releases its slot when an operation fails", async () => {
		const scheduler = new Scheduler({ maxConcurrent: 1, maxPending: 100 });
		await expect(
			scheduler.run({ key: null, heavy: true }, async () => Promise.reject(new Error("x"))),
		).rejects.toThrow("x");
		await expect(scheduler.run({ key: null, heavy: true }, async () => "ok")).resolves.toBe("ok");
		expect(scheduler.stats()).toEqual({ pending: 0, active: 0, keys: 0 });
	});

	it("refuses new work beyond maxPending with RATE_LIMITED, and recovers", async () => {
		const scheduler = new Scheduler({ maxConcurrent: 1, maxPending: 2 });
		const gate = deferred();
		const a = scheduler.run({ key: null, heavy: true }, () => gate.promise);
		const b = scheduler.run({ key: null, heavy: true }, () => gate.promise);
		const refused = await scheduler
			.run({ key: null, heavy: true }, async () => 1)
			.then(
				() => undefined,
				(e: unknown) => e,
			);
		expect(refused).toBeInstanceOf(AppError);
		expect(refused).toMatchObject({ code: "RATE_LIMITED" });
		gate.resolve();
		await Promise.all([a, b]);
		await expect(scheduler.run({ key: null, heavy: true }, async () => 3)).resolves.toBe(3);
	});

	it("forgets keys once their queue drains", async () => {
		const scheduler = new Scheduler({ maxConcurrent: 4, maxPending: 100 });
		await Promise.all(
			["a", "b", "c"].map((k) => scheduler.run({ key: k, heavy: true }, async () => k)),
		);
		await waitUntil(() => scheduler.stats().keys === 0, "keys to be released");
	});
});
