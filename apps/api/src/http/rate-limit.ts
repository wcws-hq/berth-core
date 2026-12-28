import { appendAudit, auditLog } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { Deps } from "../deps";
import { addressKey, type RateLimiter, type RateRule } from "../rate-limit";
import type { AppEnv } from "./request";

const log = getLogger("http.auth");

export type RouteLimit = {
	match: (method: string, path: string) => boolean;
	name: string;
	rule: RateRule;
};

/** Per-IP limits applied before the request reaches Better Auth or tRPC. */
export function routeRateLimits(
	limiter: RateLimiter,
	limits: RouteLimit[],
): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		const path = new URL(c.req.url).pathname;
		const ip = c.get("clientIp");
		for (const limit of limits) {
			if (!limit.match(c.req.method, path)) continue;
			const result = limiter.hit(`http:${limit.name}:${addressKey(ip)}`, limit.rule);
			if (!result.ok) {
				c.header("retry-after", String(result.retryAfterSec));
				return c.json({ error: "Too many requests" }, 429);
			}
		}
		return next();
	};
}

/** Defaults: tight on credential endpoints, loose on everything under /api. */
export const DEFAULT_ROUTE_LIMITS: RouteLimit[] = [
	{
		name: "auth-credentials",
		match: (m, p) =>
			m === "POST" &&
			/^\/api\/auth\/(sign-in|two-factor\/verify|passkey\/verify-authentication)/.test(p),
		rule: { max: 10, windowSec: 60 },
	},
	{ name: "auth", match: (_m, p) => p.startsWith("/api/auth/"), rule: { max: 60, windowSec: 60 } },
	{ name: "api", match: (_m, p) => p.startsWith("/api/trpc/"), rule: { max: 1200, windowSec: 60 } },
	{
		name: "upload",
		match: (m, p) => m === "POST" && p === "/api/uploads",
		rule: { max: 30, windowSec: 600 },
	},
	{
		// A dump arrives in parts of up to 32 MiB, so one upload is hundreds of requests from one address.
		name: "database-dump",
		match: (_m, p) => p.startsWith("/api/database-dumps/"),
		rule: { max: 1200, windowSec: 600 },
	},
	{
		name: "platform-backup",
		match: (m, p) => m === "POST" && p === "/api/platform/backup/download",
		rule: { max: 6, windowSec: 600 },
	},
	{
		// The public status pages and their feeds are unauthenticated and cheap to ask for, so they are capped per address.
		name: "status-public",
		match: (m, p) =>
			m === "GET" && (p.startsWith("/api/status/") || /^\/status\/[^/]+\/feed\.[a-z]+$/.test(p)),
		rule: { max: 120, windowSec: 60 },
	},
];

/** Failed sign-ins allowed per account and client address per window. */
export const FAILED_SIGN_IN_PER_ACCOUNT: RateRule = { max: 10, windowSec: 900 };
/** Failed sign-ins allowed per client address per window, over all accounts. */
export const FAILED_SIGN_IN_PER_ADDRESS: RateRule = { max: 40, windowSec: 900 };
/** Failed sign-ins allowed per account per window, over all client addresses. */
export const FAILED_SIGN_IN_GLOBAL: RateRule = { max: 30, windowSec: 3600 };
/** A sign-in body is an email and a password; anything bigger is not one. */
const MAX_SIGN_IN_BODY_BYTES = 16 * 1024;

/** The body text, or null when it is longer than `maxBytes`; never buffers more than that. */
async function readCapped(req: Request, maxBytes: number): Promise<string | null> {
	if (!req.body) return "";
	const declared = Number(req.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) return null;
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			// Not awaited: on a cloned request the returned promise settles only once the other branch of
			// the tee is cancelled too, which would hang the request for as long as the client keeps it open.
			void reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** How long an address that signed in successfully counts as the account's own. */
const KNOWN_ADDRESS_DAYS = 30;

/**
 * Whether `address` (as `addressKey`) completed a sign-in for `email` in the last 30 days, from the `auth.login`
 * audit rows. Only read once the account's global ceiling is tripped, so a normal sign-in costs no query.
 */
async function isKnownAddress(db: Deps["db"], email: string, address: string): Promise<boolean> {
	const since = new Date(Date.now() - KNOWN_ADDRESS_DAYS * 86_400_000);
	const rows = await db
		.selectDistinct({ ip: auditLog.ip })
		.from(auditLog)
		.where(
			and(
				eq(auditLog.action, "auth.login"),
				sql`lower(${auditLog.actorLabel}) = ${email}`,
				gt(auditLog.ts, since),
				isNotNull(auditLog.ip),
			),
		)
		.limit(500);
	return rows.some((r) => r.ip !== null && addressKey(r.ip) === address);
}

/**
 * Throttle on password sign-in failures, on top of the per-IP request limits above. Only failed attempts count; a
 * correct password never does. Three limits:
 * - per account AND client address (10 per 15 minutes): bad guesses for an owner's email from one address hold that
 *   address back, not the owner signing in from another;
 * - per client address over all accounts (40 per 15 minutes): one source cannot try account after account;
 * - per account over all addresses (30 per hour): a botnet that spreads guesses over many addresses is stopped.
 *   While it is tripped, only addresses that completed a sign-in for the account in the last 30 days still get
 *   through (under their own limits), so the real owner is not locked out. The first trip per account and hour is
 *   written to the audit log with the account and the count, nothing else.
 * An address is a client address, or its /64 network for IPv6. Second-factor failures are counted per account by
 * Better Auth's own lockout, which `auth.ts` configures explicitly.
 */
export function accountRateLimits(deps: Pick<Deps, "limiter" | "db">): MiddlewareHandler<AppEnv> {
	const { limiter, db } = deps;
	return async (c, next) => {
		const path = new URL(c.req.url).pathname;
		if (c.req.method !== "POST" || path !== "/api/auth/sign-in/email") return next();
		const raw = await readCapped(c.req.raw.clone(), MAX_SIGN_IN_BODY_BYTES);
		if (raw === null) return c.json({ error: "Request body too large" }, 413);
		let body: unknown = null;
		try {
			body = JSON.parse(raw);
		} catch {
			// Not JSON: Better Auth will reject it; there is no account to count against.
		}
		const email =
			typeof body === "object" && body !== null && "email" in body && typeof body.email === "string"
				? body.email.trim().toLowerCase()
				: null;
		if (email === null || email.length === 0) return next();
		const address = addressKey(c.get("clientIp"));
		const pairKey = `http:auth-fail:${email}|${address}`;
		const ceilingKey = `http:auth-fail-address:${address}`;
		const globalKey = `http:auth-fail-global:${email}`;
		let blocked = [
			limiter.peek(pairKey, FAILED_SIGN_IN_PER_ACCOUNT),
			limiter.peek(ceilingKey, FAILED_SIGN_IN_PER_ADDRESS),
		].find((r) => !r.ok);
		const global = limiter.peek(globalKey, FAILED_SIGN_IN_GLOBAL);
		if (!blocked && !global.ok && !(await isKnownAddress(db, email, address))) blocked = global;
		if (blocked && !blocked.ok) {
			c.header("retry-after", String(blocked.retryAfterSec));
			return c.json({ error: "Too many failed sign-in attempts. Try again later." }, 429);
		}
		await next();
		if (c.res.status >= 400) {
			limiter.hit(pairKey, FAILED_SIGN_IN_PER_ACCOUNT);
			limiter.hit(ceilingKey, FAILED_SIGN_IN_PER_ADDRESS);
			const wasOpen = limiter.peek(globalKey, FAILED_SIGN_IN_GLOBAL).ok;
			limiter.hit(globalKey, FAILED_SIGN_IN_GLOBAL);
			if (wasOpen && !limiter.peek(globalKey, FAILED_SIGN_IN_GLOBAL).ok) {
				await appendAudit(db, {
					organizationId: null,
					actorType: "system",
					action: "auth.login_ceiling",
					resourceType: "user",
					resourceName: email,
					metadata: {
						failures: FAILED_SIGN_IN_GLOBAL.max,
						windowMinutes: FAILED_SIGN_IN_GLOBAL.windowSec / 60,
					},
				}).catch((err: unknown) => log.error({ err }, "recording the sign-in ceiling failed"));
			}
		}
	};
}
