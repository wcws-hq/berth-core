import { describe, expect, it } from "vitest";
import { addressKey, RateLimiter } from "./rate-limit";

describe("addressKey", () => {
	it("keeps an IPv4 address and reads an IPv4-mapped IPv6 address as the IPv4 one", () => {
		expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
		expect(addressKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
	});

	it("gives every address of an IPv6 /64 the same key, and different networks different ones", () => {
		const a = addressKey("2001:db8:1:2::1");
		expect(addressKey("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe(a);
		expect(addressKey("2001:0DB8:1:2:0:0:0:9")).toBe(a);
		expect(addressKey("2001:db8:1:3::1")).not.toBe(a);
		expect(addressKey("2001:db8:2:2::1")).not.toBe(a);
		expect(addressKey("::1")).toBe(addressKey("0:0:0:0:5::1"));
	});

	it("leaves a value that is not an address alone", () => {
		expect(addressKey("unknown")).toBe("unknown");
	});
});

describe("RateLimiter eviction", () => {
	const rule = { max: 1, windowSec: 60 };

	it("never evicts a bucket that is blocked right now, however many keys arrive", () => {
		const limiter = new RateLimiter(() => 0, 100);
		limiter.hit("victim", rule);
		expect(limiter.hit("victim", rule).ok).toBe(false);
		// Every other bucket is at its limit too, so none of them is "just a counter" to throw away; yet a flood of
		// new keys must still not push the blocked one out.
		for (let i = 0; i < 10_000; i++) limiter.hit(`ip:${i}`, { max: 5, windowSec: 60 });
		expect(limiter.size).toBeLessThanOrEqual(100);
		expect(limiter.hit("victim", rule).ok).toBe(false);
	});

	it("prefers to evict buckets that are not blocked", () => {
		const limiter = new RateLimiter(() => 0, 3);
		limiter.hit("blocked", rule);
		limiter.hit("blocked", rule);
		limiter.hit("idle-a", { max: 5, windowSec: 60 });
		limiter.hit("idle-b", { max: 5, windowSec: 60 });
		limiter.hit("new", rule);
		expect(limiter.peek("blocked", rule).ok).toBe(false);
	});

	it("refuses a new key rather than forget a blocked one when every bucket is blocked", () => {
		const limiter = new RateLimiter(() => 0, 3);
		for (const key of ["a", "b", "c"]) {
			limiter.hit(key, rule);
			limiter.hit(key, rule);
		}
		const result = limiter.hit("d", rule);
		expect(result.ok).toBe(false);
		expect(limiter.size).toBe(3);
		for (const key of ["a", "b", "c"]) expect(limiter.peek(key, rule).ok).toBe(false);
	});

	it("peek never counts", () => {
		const limiter = new RateLimiter(() => 0);
		for (let i = 0; i < 5; i++) expect(limiter.peek("k", rule).ok).toBe(true);
		expect(limiter.size).toBe(0);
		expect(limiter.hit("k", rule).ok).toBe(true);
	});
});
