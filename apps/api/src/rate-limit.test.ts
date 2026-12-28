import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rate-limit";

describe("RateLimiter", () => {
	it("allows up to max hits per window, then reports retry-after, then resets", () => {
		let now = 1_000_000;
		const limiter = new RateLimiter(() => now);
		const rule = { max: 3, windowSec: 10 };
		expect(limiter.hit("k", rule)).toEqual({ ok: true });
		expect(limiter.hit("k", rule)).toEqual({ ok: true });
		expect(limiter.hit("k", rule)).toEqual({ ok: true });
		expect(limiter.hit("k", rule)).toEqual({ ok: false, retryAfterSec: 10 });
		now += 4_000;
		expect(limiter.hit("k", rule)).toEqual({ ok: false, retryAfterSec: 6 });
		now += 6_000;
		expect(limiter.hit("k", rule)).toEqual({ ok: true });
	});

	it("keeps keys independent", () => {
		const limiter = new RateLimiter(() => 0);
		expect(limiter.hit("a", { max: 1, windowSec: 5 }).ok).toBe(true);
		expect(limiter.hit("a", { max: 1, windowSec: 5 }).ok).toBe(false);
		expect(limiter.hit("b", { max: 1, windowSec: 5 }).ok).toBe(true);
	});

	it("stays within its bucket cap under a flood of distinct keys and evicts the oldest first", () => {
		const limiter = new RateLimiter(() => 0, 100);
		const rule = { max: 2, windowSec: 60 };
		for (let i = 0; i < 10_000; i++) limiter.hit(`ip:${i}`, rule);
		expect(limiter.size).toBe(100);
		// The newest keys are still tracked (one more hit is allowed, then blocked), the oldest were forgotten.
		expect(limiter.hit("ip:9999", rule).ok).toBe(true);
		expect(limiter.hit("ip:9999", rule).ok).toBe(false);
		expect(limiter.hit("ip:0", rule).ok).toBe(true);
	});
});
