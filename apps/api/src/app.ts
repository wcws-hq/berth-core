import type { Socket } from "node:net";
import { trpcServer } from "@hono/trpc-server";
import { pingDb } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { CLIENT_IP_HEADER, isExposedAuthPath } from "./auth";
import { createContext } from "./context";
import type { Deps } from "./deps";
import { probe } from "./health";
import { csrfProtection } from "./http/csrf";
import { accountRateLimits, DEFAULT_ROUTE_LIMITS, routeRateLimits } from "./http/rate-limit";
import { redactPath } from "./http/redact";
import { type AppEnv, requestContext } from "./http/request";
import { securityHeaders } from "./http/security";
import { staticSite } from "./http/static";
import { mountBrandingRoutes } from "./modules/branding/http";
import { DUMP_UPLOAD_PREFIX, mountDumpRoutes } from "./modules/database";
import { mountDeployHookRoutes } from "./modules/deploy";
import { mountGithubAppRoutes } from "./modules/githubApp";
import { mountPlatformRoutes } from "./modules/platform/http";
import { mountTerminalRoutes } from "./modules/terminal";
import { mountUploadRoutes } from "./modules/upload";
import { mountStatusRoutes } from "./modules/uptime";
import { mountWebhookRoutes } from "./modules/webhook";
import { appRouter } from "./router";

const log = getLogger("app");
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Sign-in and account endpoints take a few short fields. */
const AUTH_BODY_BYTES = 64 * 1024;
/** Platform routes take no body of consequence. */
const PLATFORM_BODY_BYTES = 16 * 1024;
const READINESS_DB_TIMEOUT_MS = 2000;
const UPLOAD_PATH = "/api/uploads";

type NodeBindings = { incoming?: { socket?: Socket } };

/** Build the HTTP app. Takes all dependencies explicitly so tests can run it without a socket. */
export function createApp(deps: Deps): Hono<AppEnv> {
	const { config } = deps;
	const app = new Hono<AppEnv>();

	app.use("*", requestContext(config));
	app.use("*", securityHeaders(config));
	app.use("/api/*", async (c, next) => {
		await next();
		// A handler that chose its own caching (the public branding assets and query) keeps it.
		if (!c.res.headers.has("cache-control")) c.header("cache-control", "no-store");
		// A server-sent-event response never ends by itself: remember its socket so shutdown can cut it.
		if (c.res.headers.get("content-type")?.startsWith("text/event-stream")) {
			const socket = (c.env as NodeBindings | undefined)?.incoming?.socket;
			if (socket) deps.readiness.trackStream(socket);
		}
	});
	// Once shutdown has begun, keep-alive connections must not start new work.
	app.use("*", async (c, next) => {
		if (!deps.readiness.isDraining) return next();
		const path = new URL(c.req.url).pathname;
		if (path === "/healthz" || path === "/readyz") return next();
		c.header("connection", "close");
		c.header("retry-after", "5");
		return c.json({ error: "The server is shutting down" }, 503);
	});
	app.use("*", csrfProtection(config));
	app.use("*", routeRateLimits(deps.limiter, DEFAULT_ROUTE_LIMITS));
	app.use("/api/auth/*", accountRateLimits(deps));
	// Request bodies are capped per route class. Only uploads are large, and their routes stream the body under
	// their own caps: 200 MiB for a source archive, one part at a time for a database dump.
	const tooLarge = (c: Context) => c.json({ error: "Request body too large" }, 413);
	const authBody = bodyLimit({ maxSize: AUTH_BODY_BYTES, onError: tooLarge });
	const platformBody = bodyLimit({ maxSize: PLATFORM_BODY_BYTES, onError: tooLarge });
	const apiBody = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge });
	app.use("/api/*", (c, next) => {
		const path = new URL(c.req.url).pathname;
		if (path === UPLOAD_PATH || path.startsWith(`${DUMP_UPLOAD_PREFIX}/`)) return next();
		if (path.startsWith("/api/auth/")) return authBody(c, next);
		if (path.startsWith("/api/platform/")) return platformBody(c, next);
		return apiBody(c, next);
	});

	app.get("/healthz", (c) => c.json({ status: "ok" }));
	// Readiness: the database answers and the critical loops run. Liveness (/healthz) never looks at either.
	app.get("/readyz", async (c) => {
		const database = await probe(() => pingDb(deps.handle), READINESS_DB_TIMEOUT_MS);
		const state = deps.readiness.evaluate();
		if (database.ok && state.ok) return c.json({ status: "ok", database: "ok" });
		if (!database.ok) {
			log.error({ error: database.error }, "readiness check failed: database unreachable");
		}
		return c.json(
			{
				status: state.draining ? "draining" : "unavailable",
				database: database.ok ? "ok" : "down",
				...(state.failing.length > 0 ? { failing: state.failing } : {}),
			},
			503,
		);
	});

	// Better Auth: only the allow-listed endpoints are reachable. The trusted client IP replaces
	// any caller-supplied value so session IP tracking cannot be spoofed.
	app.on(["GET", "POST"], "/api/auth/*", (c) => {
		const path = new URL(c.req.url).pathname.slice("/api/auth".length);
		if (!isExposedAuthPath(path)) return c.json({ error: "Not found" }, 404);
		const headers = new Headers(c.req.raw.headers);
		headers.set(CLIENT_IP_HEADER, c.get("clientIp"));
		headers.set("x-request-id", c.get("requestId"));
		return deps.auth.handler(new Request(c.req.raw, { headers }));
	});

	app.use(
		"/api/trpc/*",
		trpcServer({
			router: appRouter,
			endpoint: "/api/trpc",
			// Only the public branding query may be cached, and only when nothing else shares its (batched) response.
			responseMeta: ({ paths, type, errors }) =>
				type === "query" &&
				errors.length === 0 &&
				paths?.length === 1 &&
				paths[0] === "branding.get"
					? { headers: { "cache-control": "public, max-age=60" } }
					: {},
			createContext: (opts, c) => {
				const headers = new Headers(opts.req.headers);
				headers.set(CLIENT_IP_HEADER, c.get("clientIp"));
				headers.set("x-request-id", c.get("requestId"));
				return createContext(deps, {
					requestId: c.get("requestId"),
					ip: c.get("clientIp"),
					headers,
					resHeaders: opts.resHeaders,
				});
			},
		}),
	);

	mountUploadRoutes(app, deps);
	mountDumpRoutes(app, deps);
	mountPlatformRoutes(app, deps);
	mountBrandingRoutes(app, deps);
	mountGithubAppRoutes(app, deps);
	mountStatusRoutes(app, deps);
	app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
	mountWebhookRoutes(app, deps);
	mountDeployHookRoutes(app, deps);
	mountTerminalRoutes(app);
	app.use("*", staticSite(config.paths.webDist));

	app.notFound((c) => c.json({ error: "Not found" }, 404));
	app.onError((err, c) => {
		// Errors Hono raises itself (malformed body, bad request) carry a client-safe status.
		if (err instanceof HTTPException) return err.getResponse();
		log.error({ err, path: redactPath(new URL(c.req.url).pathname) }, "unhandled error");
		return c.json({ error: "Internal server error" }, 500);
	});
	return app;
}
