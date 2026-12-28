import { getLogger } from "@wcws/logger";
import type { MiddlewareHandler } from "hono";
import type { Config } from "../config";
import { redactPath } from "./redact";
import type { AppEnv } from "./request";

const log = getLogger("csrf");
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type OriginFacts = {
	origin: string | undefined;
	hasCookie: boolean;
	secFetchSite: string | undefined;
};

/**
 * The Origin rule shared by state-changing HTTP requests and WebSocket upgrades.
 *  - An `Origin` header must be one of our trusted origins.
 *  - Without `Origin`, a request that carries cookies is rejected (browsers always send Origin on
 *    cross-site POSTs and on every WebSocket handshake); cookie-less requests (API keys, CLI) are allowed.
 *  - `Sec-Fetch-Site: cross-site` is rejected outright when cookies are present.
 */
export function originAllowed(facts: OriginFacts, trusted: ReadonlySet<string>): boolean {
	let allowed = facts.origin ? trusted.has(facts.origin) : !facts.hasCookie;
	if (allowed && facts.hasCookie && facts.secFetchSite === "cross-site") allowed = false;
	return allowed;
}

export function csrfProtection(config: Config): MiddlewareHandler<AppEnv> {
	const trusted = new Set(config.trustedOrigins);
	return async (c, next) => {
		if (SAFE_METHODS.has(c.req.method)) return next();
		const origin = c.req.header("origin");
		const allowed = originAllowed(
			{
				origin,
				hasCookie: Boolean(c.req.header("cookie")),
				secFetchSite: c.req.header("sec-fetch-site"),
			},
			trusted,
		);
		if (!allowed) {
			log.warn(
				{ origin: origin ?? null, path: redactPath(new URL(c.req.url).pathname) },
				"rejected cross-origin state-changing request",
			);
			return c.json({ error: "Cross-origin request rejected" }, 403);
		}
		return next();
	};
}
