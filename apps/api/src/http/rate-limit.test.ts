import { appendAudit, auditLog } from "@wcws/db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../../test/harness";
import { RateLimiter } from "../rate-limit";
import {
	accountRateLimits,
	FAILED_SIGN_IN_GLOBAL,
	FAILED_SIGN_IN_PER_ACCOUNT,
	FAILED_SIGN_IN_PER_ADDRESS,
} from "./rate-limit";
import type { AppEnv } from "./request";

const GOOD = "right";

describe("sign-in failure limits", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	/** A sign-in endpoint that accepts one password, behind the limit, with the client address from a header. */
	function app(limiter: RateLimiter) {
		const reached = { count: 0 };
		const a = new Hono<AppEnv>();
		a.use("*", async (c, next) => {
			c.set("clientIp", c.req.header("x-test-ip") ?? "unknown");
			await next();
		});
		a.use("/api/auth/*", accountRateLimits({ limiter, db: h.deps.db }));
		a.post("/api/auth/sign-in/email", async (c) => {
			reached.count++;
			const body: { password?: string } = await c.req.json();
			return body.password === GOOD ? c.json({ ok: true }) : c.json({ error: "bad" }, 401);
		});
		return Object.assign(a, { reached });
	}
	type TestApp = ReturnType<typeof app>;

	const attempt = (a: TestApp, ip: string, email: string, password: string) =>
		a.request("/api/auth/sign-in/email", {
			method: "POST",
			headers: { "content-type": "application/json", "x-test-ip": ip },
			body: JSON.stringify({ email, password }),
		});

	let n = 0;
	const account = () => `owner${++n}@example.com`;
	const knownAddress = (email: string, ip: string) =>
		appendAudit(h.deps.db, {
			organizationId: null,
			actorType: "user",
			actorLabel: email,
			action: "auth.login",
			ip,
		});
	/** A botnet: one wrong guess from each of `count` different addresses. */
	const botnet = async (a: TestApp, email: string, count: number) => {
		for (let i = 0; i < count; i++) {
			await attempt(a, `198.51.${Math.floor(i / 200)}.${(i % 200) + 1}`, email, "wrong");
		}
	};

	it("counts failures only: any number of correct sign-ins is never limited", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		for (let i = 0; i < 100; i++) {
			expect((await attempt(a, "203.0.113.1", email, GOOD)).status).toBe(200);
		}
	});

	it("refuses an address after too many failures for one account, even with the right password, and says when to retry", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		for (let i = 0; i < FAILED_SIGN_IN_PER_ACCOUNT.max; i++) {
			expect((await attempt(a, "198.51.100.5", email, "wrong")).status).toBe(401);
		}
		const blocked = await attempt(a, "198.51.100.5", email.toUpperCase(), GOOD);
		expect(blocked.status).toBe(429);
		expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
	});

	it("holds a single address that tries account after account, with a looser ceiling", async () => {
		const a = app(new RateLimiter(() => 0));
		for (let i = 0; i < FAILED_SIGN_IN_PER_ADDRESS.max; i++) {
			expect((await attempt(a, "198.51.100.77", account(), "wrong")).status).toBe(401);
		}
		expect((await attempt(a, "198.51.100.77", account(), GOOD)).status).toBe(429);
		expect((await attempt(a, "203.0.113.50", account(), GOOD)).status).toBe(200);
	});

	it("stops a botnet of 100 addresses at the account's global ceiling", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		await botnet(a, email, 100);
		// Only the failures up to the ceiling ever reached the sign-in endpoint.
		expect(a.reached.count).toBe(FAILED_SIGN_IN_GLOBAL.max);
		// Fresh addresses are refused now, whatever they send.
		expect((await attempt(a, "192.0.2.200", email, "wrong")).status).toBe(429);
		expect((await attempt(a, "192.0.2.201", email, GOOD)).status).toBe(429);
		expect(a.reached.count).toBe(FAILED_SIGN_IN_GLOBAL.max);
		// Other accounts are not affected.
		expect((await attempt(a, "192.0.2.202", account(), GOOD)).status).toBe(200);
	});

	it("lets the owner sign in from an address that signed in before while an unknown address is refused", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		await knownAddress(email, "203.0.113.9");
		await botnet(a, email, 60);
		expect((await attempt(a, "203.0.113.9", email, GOOD)).status).toBe(200);
		expect((await attempt(a, "203.0.113.10", email, GOOD)).status).toBe(429);
	});

	it("matches a known IPv6 address by its /64 network", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		await knownAddress(email, "2001:db8:aa:bb::5");
		await botnet(a, email, 60);
		expect((await attempt(a, "2001:db8:aa:bb:1:2:3:4", email, GOOD)).status).toBe(200);
		expect((await attempt(a, "2001:db8:aa:cc::5", email, GOOD)).status).toBe(429);
	});

	it("refuses the owner from a new address during an attack, and from a known one only under its own limits", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		await knownAddress(email, "203.0.113.9");
		await botnet(a, email, 60);
		expect((await attempt(a, "203.0.113.77", email, GOOD)).status).toBe(429);
		// A known address that guesses wrong is still held back by its own per-address limit.
		for (let i = 0; i < FAILED_SIGN_IN_PER_ACCOUNT.max; i++) {
			await attempt(a, "203.0.113.9", email, "wrong");
		}
		expect((await attempt(a, "203.0.113.9", email, GOOD)).status).toBe(429);
	});

	it("treats an address as known only for the account that signed in from it", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		await knownAddress(account(), "203.0.113.31");
		await botnet(a, email, 40);
		expect((await attempt(a, "203.0.113.31", email, GOOD)).status).toBe(429);
	});

	it("writes one audit entry per account when the global ceiling trips, naming the account and the count only", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		await botnet(a, email, 100);
		const rows = (
			await h.db.db.select().from(auditLog).where(eq(auditLog.action, "auth.login_ceiling"))
		).filter((r) => r.resourceName === email);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.metadata).toEqual({ failures: FAILED_SIGN_IN_GLOBAL.max, windowMinutes: 60 });
		expect(JSON.stringify(rows[0])).not.toContain("198.51");
	});

	it("forgets the failures after the window", async () => {
		let now = 0;
		const a = app(new RateLimiter(() => now));
		const email = account();
		await botnet(a, email, 40);
		expect((await attempt(a, "192.0.2.50", email, GOOD)).status).toBe(429);
		now += FAILED_SIGN_IN_GLOBAL.windowSec * 1000 + 1;
		expect((await attempt(a, "192.0.2.50", email, GOOD)).status).toBe(200);
	});

	it("counts every address of an IPv6 /64 as one client", async () => {
		const a = app(new RateLimiter(() => 0));
		const email = account();
		for (let i = 0; i < FAILED_SIGN_IN_PER_ACCOUNT.max; i++) {
			await attempt(a, `2001:db8:1:2:${i}::${i + 1}`, email, "wrong");
		}
		expect((await attempt(a, "2001:db8:1:2:ffff::1", email, GOOD)).status).toBe(429);
		expect((await attempt(a, "2001:db8:1:3::1", email, GOOD)).status).toBe(200);
	});
});
