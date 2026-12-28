import { isIP } from "node:net";

export type RateRule = { max: number; windowSec: number };
export type RateResult = { ok: true } | { ok: false; retryAfterSec: number };

type Bucket = { count: number; max: number; resetAt: number };

/** Upper bound on live buckets. Keys can derive from attacker input (addresses, account names). */
const MAX_BUCKETS = 50_000;
/** How many of the oldest buckets one insert looks through for one that may go; keeps every insert cheap. */
const EVICTION_SCAN = 256;

/**
 * The part of a client address a limit is counted against. An IPv4 address is its own key. A whole IPv6 /64 is one
 * network (a single subscriber routinely holds 2^64 addresses), so every address in it shares one key; an
 * IPv4-mapped IPv6 address counts as the IPv4 address it carries. Anything that is not an address is kept as is.
 */
export function addressKey(ip: string): string {
	const bare = ip.replace(/^\[|\]$/g, "");
	const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare);
	if (mapped?.[1]) return mapped[1];
	if (isIP(bare) !== 6) return ip;
	const [head = "", tail = ""] = bare.split("%")[0]?.toLowerCase().split("::") ?? [];
	const lead = head === "" ? [] : head.split(":");
	const rest = tail === "" ? [] : tail.split(":");
	const groups = bare.includes("::")
		? [...lead, ...new Array<string>(Math.max(0, 8 - lead.length - rest.length)).fill("0"), ...rest]
		: lead;
	return `${groups
		.slice(0, 4)
		.map((g) => Number.parseInt(g || "0", 16).toString(16))
		.join(":")}::/64`;
}

/**
 * In-memory fixed-window limiter. Good enough for one API process (this is a single-node
 * control plane); state resets on restart, which is acceptable for brute-force throttling.
 * The number of buckets is capped: past the cap an old bucket that is not blocked is evicted for each new key, so a
 * flood of distinct keys cannot grow memory without bound. A bucket that is blocked right now is never evicted: forgetting
 * it would let the caller it holds back start over. When nothing can go, the new key is refused instead.
 */
export class RateLimiter {
	private readonly buckets = new Map<string, Bucket>();
	private lastSweep = 0;

	constructor(
		private readonly now: () => number = Date.now,
		private readonly maxBuckets: number = MAX_BUCKETS,
	) {}

	/** Live buckets, for tests and metrics. */
	get size(): number {
		return this.buckets.size;
	}

	/** Count one hit against `key`. */
	hit(key: string, rule: RateRule): RateResult {
		const now = this.now();
		this.sweep(now);
		const existing = this.buckets.get(key);
		if (!existing || existing.resetAt <= now) {
			this.buckets.delete(key);
			if (!this.makeRoom(now)) return { ok: false, retryAfterSec: this.soonestReset(now) };
			this.buckets.set(key, { count: 1, max: rule.max, resetAt: now + rule.windowSec * 1000 });
			return { ok: true };
		}
		if (existing.count >= rule.max) {
			return { ok: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
		}
		existing.count++;
		existing.max = rule.max;
		return { ok: true };
	}

	/** Whether `key` is over its limit right now, without counting anything. */
	peek(key: string, rule: RateRule): RateResult {
		const now = this.now();
		const existing = this.buckets.get(key);
		if (!existing || existing.resetAt <= now || existing.count < rule.max) return { ok: true };
		return { ok: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
	}

	/** Drop expired buckets at most once a minute so idle keys do not pile up. */
	private sweep(now: number): void {
		if (now - this.lastSweep < 60_000) return;
		this.lastSweep = now;
		for (const [key, bucket] of this.buckets) {
			if (bucket.resetAt <= now) this.buckets.delete(key);
		}
	}

	/**
	 * Called before inserting: when full, evict the oldest-inserted bucket that is not blocked (looking through a bounded
	 * number of them, so a flood cannot burn CPU either). False when none could go.
	 */
	private makeRoom(now: number): boolean {
		if (this.buckets.size < this.maxBuckets) return true;
		let scanned = 0;
		for (const [key, bucket] of this.buckets) {
			if (bucket.resetAt <= now || bucket.count < bucket.max) {
				this.buckets.delete(key);
				return true;
			}
			if (++scanned >= EVICTION_SCAN) break;
		}
		return false;
	}

	private soonestReset(now: number): number {
		let soonest = Number.POSITIVE_INFINITY;
		let scanned = 0;
		for (const bucket of this.buckets.values()) {
			soonest = Math.min(soonest, bucket.resetAt);
			if (++scanned >= EVICTION_SCAN) break;
		}
		return Number.isFinite(soonest) ? Math.max(1, Math.ceil((soonest - now) / 1000)) : 1;
	}
}
