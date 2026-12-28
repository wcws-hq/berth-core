import { gitProvider } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq, isNotNull } from "drizzle-orm";
import type { Hono, Context as HonoContext } from "hono";
import { CLIENT_IP_HEADER } from "../../auth";
import { type Context, createContext } from "../../context";
import type { Deps } from "../../deps";
import type { AppEnv } from "../../http/request";
import { addressKey } from "../../rate-limit";
import { convertManifestCode, fetchInstallation } from "./client";
import {
	appPrivateKey,
	ensureInstallationProvider,
	installPageUrl,
	loadApp,
	saveApp,
} from "./service";
import { consumeState, InvalidStateError, issueState } from "./state";
import { forgetInstallationToken, signAppJwt } from "./token";

const log = getLogger("githubApp");

/** Registered REST routes of this module; `githubApp.test.ts` proves each one is mounted. */
export const GITHUB_APP_ROUTES = [
	{ method: "GET", path: "/api/github-app/callback" },
	{ method: "GET", path: "/api/github-app/installed" },
] as const;

const IP_RULE = { max: 60, windowSec: 60 };
const USER_RULE = { max: 60, windowSec: 600 };
const INSTALLATION_ID_RE = /^\d{1,20}$/;

type Outcome = "installed" | "updated" | "requested" | "error";
type Reason = "signin" | "forbidden" | "expired" | "github" | "unknown";

/** Redirects always go to this server's own Git providers page or to a fixed github.com address. */
const providersPage = (deps: Deps, params: Record<string, string>): string => {
	const url = new URL("/settings/git-providers", deps.config.baseUrl);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	return url.toString();
};

const done = (
	c: HonoContext<AppEnv>,
	deps: Deps,
	outcome: Outcome,
	extra: Record<string, string> = {},
) => c.redirect(providersPage(deps, { githubApp: outcome, ...extra }), 302);

const failed = (c: HonoContext<AppEnv>, deps: Deps, reason: Reason) =>
	done(c, deps, "error", { reason });

const escapeAttr = (s: string): string =>
	s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Session cookies are SameSite=Strict, so the browser leaves them off a request that arrives as a redirect
 * from github.com. This page sends the same request again from this site's own page, which is same-site and
 * carries the cookie. The `_b` marker means it happens once; nothing is consumed before the session is known.
 */
function bounce(c: HonoContext<AppEnv>, deps: Deps) {
	const url = new URL(c.req.path, deps.config.baseUrl);
	for (const [k, v] of Object.entries(c.req.query())) url.searchParams.set(k, v);
	url.searchParams.set("_b", "1");
	const href = escapeAttr(url.toString());
	return c.html(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Berth</title>` +
			`<meta name="viewport" content="width=device-width,initial-scale=1">` +
			`<meta http-equiv="refresh" content="0;url=${href}"></head>` +
			`<body style="background:#000;color:#ddd;font-family:system-ui,sans-serif;padding:2rem">` +
			`<p>Finishing the GitHub connection. <a style="color:#fff" href="${href}">Continue</a> if nothing happens.</p>` +
			`</body></html>`,
		200,
		{ "cache-control": "no-store" },
	);
}

async function sessionContext(c: HonoContext<AppEnv>, deps: Deps): Promise<Context> {
	const requestId = c.get("requestId");
	const ip = c.get("clientIp");
	const headers = new Headers(c.req.raw.headers);
	headers.set(CLIENT_IP_HEADER, ip);
	headers.set("x-request-id", requestId);
	return createContext(deps, { requestId, ip, headers, resHeaders: new Headers() });
}

type Caller = Context & { user: NonNullable<Context["user"]>; org: NonNullable<Context["org"]> };

/** Signed-in, in an organization, and allowed to connect Git providers; otherwise the reason it is not. */
function requireCaller(ctx: Context): Caller | Reason {
	if (!ctx.user) return "signin";
	if (!ctx.org || !ctx.perms.has("gitProvider:create")) return "forbidden";
	return ctx as Caller;
}

export function mountGithubAppRoutes(app: Hono<AppEnv>, deps: Deps): void {
	// Back from GitHub after the person created the app: trade the one-time code for the app's credentials.
	app.get("/api/github-app/callback", async (c) => {
		const ip = c.get("clientIp");
		if (!deps.limiter.hit(`githubapp:ip:${addressKey(ip)}`, IP_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}
		const ctx = await sessionContext(c, deps);
		const caller = requireCaller(ctx);
		if (caller === "signin" && c.req.query("_b") !== "1") return bounce(c, deps);
		if (typeof caller === "string") return failed(c, deps, caller);
		if (!deps.limiter.hit(`githubapp:user:${caller.user.id}`, USER_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}
		try {
			const flow = consumeState(deps.keyring, c.req.query("state") ?? "", "manifest");
			if (flow.userId !== caller.user.id || flow.organizationId !== caller.org.orgId) {
				log.warn(
					{ userId: caller.user.id },
					"github app callback by a different user or organization",
				);
				return failed(c, deps, "forbidden");
			}
			const converted = await convertManifestCode(c.req.query("code") ?? "");
			const row = await saveApp(caller, flow.githubAppId, caller.org.orgId, converted);
			const state = issueState(deps.keyring, {
				purpose: "install",
				organizationId: caller.org.orgId,
				userId: caller.user.id,
				githubAppId: row.id,
			});
			return c.redirect(installPageUrl(row.slug, state), 302);
		} catch (err) {
			if (err instanceof InvalidStateError) {
				return failed(c, deps, "expired");
			}
			log.error({ err, userId: caller.user.id }, "github app callback failed");
			return failed(c, deps, "github");
		}
	});

	// Back from GitHub after the person installed (or changed) the app on an account.
	app.get("/api/github-app/installed", async (c) => {
		const ip = c.get("clientIp");
		if (!deps.limiter.hit(`githubapp:ip:${addressKey(ip)}`, IP_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}
		const ctx = await sessionContext(c, deps);
		const caller = requireCaller(ctx);
		if (caller === "signin" && c.req.query("_b") !== "1") return bounce(c, deps);
		if (typeof caller === "string") return failed(c, deps, caller);
		if (!deps.limiter.hit(`githubapp:user:${caller.user.id}`, USER_RULE).ok) {
			return c.json({ error: "Too many requests" }, 429);
		}
		const installationId = c.req.query("installation_id") ?? "";
		const setupAction = c.req.query("setup_action") ?? "";
		const stateToken = c.req.query("state");
		try {
			// GitHub leaves the state out when the repository selection is changed from its own settings page.
			if (!stateToken && setupAction === "update") {
				return await refreshKnownInstallation(c, deps, caller, installationId);
			}
			const flow = consumeState(deps.keyring, stateToken ?? "", "install");
			if (flow.userId !== caller.user.id || flow.organizationId !== caller.org.orgId) {
				log.warn(
					{ userId: caller.user.id },
					"github app install by a different user or organization",
				);
				return failed(c, deps, "forbidden");
			}
			// An organization owner has to approve the request first; nothing is installed yet.
			if (setupAction === "request") return done(c, deps, "requested");
			if (!INSTALLATION_ID_RE.test(installationId)) return failed(c, deps, "unknown");
			const appRow = await loadApp(deps.db, flow.githubAppId, caller.org.orgId);
			if (!appRow) return failed(c, deps, "unknown");
			const jwt = signAppJwt(appRow.appId, appPrivateKey(deps.keyring, appRow));
			const installation = await fetchInstallation(jwt, installationId);
			if (String(installation.app_id) !== appRow.appId) return failed(c, deps, "unknown");
			const provider = await ensureInstallationProvider(caller, appRow, installation);
			if (!provider.created) forgetInstallationToken(provider.id);
			return done(c, deps, provider.created ? "installed" : "updated", { provider: provider.id });
		} catch (err) {
			if (err instanceof InvalidStateError) {
				return failed(c, deps, "expired");
			}
			log.error({ err, userId: caller.user.id }, "github app install failed");
			return failed(c, deps, "github");
		}
	});
}

/** A repository change on an installation Berth already knows: drop the cached token so the new selection applies. */
async function refreshKnownInstallation(
	c: HonoContext<AppEnv>,
	deps: Deps,
	caller: Caller,
	installationId: string,
) {
	if (!INSTALLATION_ID_RE.test(installationId)) return failed(c, deps, "unknown");
	const known = (
		await deps.db
			.select({ id: gitProvider.id })
			.from(gitProvider)
			.where(
				and(
					eq(gitProvider.organizationId, caller.org.orgId),
					eq(gitProvider.installationId, installationId),
					isNotNull(gitProvider.githubAppId),
				),
			)
			.limit(1)
	)[0];
	if (!known) return failed(c, deps, "unknown");
	forgetInstallationToken(known.id);
	return done(c, deps, "updated", { provider: known.id });
}
