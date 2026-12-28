import { randomBytes } from "node:crypto";
import { getLogger, withLogContext } from "@wcws/logger";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import type { Config } from "../config";
import { redactPath } from "./redact";

const log = getLogger("http");
const REQUEST_ID_RE = /^[A-Za-z0-9_.-]{8,64}$/;

export type AppEnv = { Variables: { requestId: string; clientIp: string } };

type NodeBindings = { incoming?: { socket?: { remoteAddress?: string } } };

/** Socket address, or (only when WCWS_TRUST_PROXY is set) the address the trusted proxy appended to X-Forwarded-For. */
function clientIp(c: HonoContext, config: Pick<Config, "trustProxy">): string {
	if (config.trustProxy) {
		const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
		if (forwarded) return forwarded;
	}
	return (c.env as NodeBindings | undefined)?.incoming?.socket?.remoteAddress ?? "unknown";
}

/** Assigns the request id and client IP, binds the id to the log context, and logs each request. */
export function requestContext(config: Config): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		const supplied = c.req.header("x-request-id");
		const requestId =
			supplied && REQUEST_ID_RE.test(supplied) ? supplied : randomBytes(9).toString("base64url");
		const ip = clientIp(c, config);
		c.set("requestId", requestId);
		c.set("clientIp", ip);
		const started = performance.now();
		await withLogContext({ requestId }, async () => {
			await next();
			// After next(): fetch-adapter handlers (tRPC) return a fresh Response that would drop earlier headers.
			c.header("x-request-id", requestId);
			const path = new URL(c.req.url).pathname;
			const quiet = path === "/healthz" || path === "/readyz" || path.startsWith("/assets/");
			(quiet ? log.debug : log.info).call(
				log,
				{
					method: c.req.method,
					path: redactPath(path),
					status: c.res.status,
					ms: Math.round(performance.now() - started),
					ip,
				},
				"request",
			);
		});
	};
}
