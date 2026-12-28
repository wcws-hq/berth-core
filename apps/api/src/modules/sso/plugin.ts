import { appendAudit } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, getSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import {
	completeLogin,
	type RequestFacts,
	type SsoDeps,
	SsoFailure,
	safeReturnTo,
	startLogin,
} from "./login";
import { asSsoSession } from "./service";

const log = getLogger("sso");

const BINDER_COOKIE = "wcws.sso_binder";
const COOKIE_PATH = "/api/auth/sso";
const COOKIE_MAX_AGE_SEC = 600;

export type SsoPluginOptions = SsoDeps & {
	/** Trusted client facts of a request (the HTTP layer overwrites the IP header, so this is never caller-supplied). */
	factsOf(headers: Headers | undefined): RequestFacts;
};

const errorUrl = (code: string): string => `/sign-in?sso_error=${encodeURIComponent(code)}`;

/**
 * The two endpoints of the OpenID Connect flow, mounted by Better Auth at `/api/auth/sso/start` and
 * `/api/auth/sso/callback`. Better Auth only provides the session machinery here (the session row and its signed
 * cookie); who may sign in, and as whom, is decided in `login.ts`.
 */
export function ssoPlugin(options: SsoPluginOptions): BetterAuthPlugin {
	const { db, config, factsOf } = options;
	const cookieOptions = {
		httpOnly: true,
		secure: config.secureCookies,
		// Lax, unlike the session cookie: the provider sends the browser back with a cross-site navigation, and a Strict
		// cookie would not come along. The cookie only binds the callback to the browser that started the flow.
		sameSite: "lax" as const,
		path: COOKIE_PATH,
	};

	async function audit(
		facts: RequestFacts,
		entry: {
			organizationId: string | null;
			userId: string | null;
			label: string | null;
			action: "auth.login" | "auth.login_failed" | "auth.sso_linked" | "member.role_change";
			metadata: Record<string, unknown>;
			resourceId?: string | null;
		},
	): Promise<void> {
		try {
			await appendAudit(db, {
				organizationId: entry.organizationId,
				actorType: entry.userId ? "user" : "system",
				actorId: entry.userId,
				actorLabel: entry.label,
				action: entry.action,
				resourceType: "user",
				resourceId: entry.resourceId ?? entry.userId,
				metadata: entry.metadata,
				ip: facts.ip,
				userAgent: facts.userAgent,
				requestId: facts.requestId,
			});
		} catch (err) {
			// Like the other login audit entries: loud in the logs, never a reason to hang or open the login.
			log.error({ err, action: entry.action }, "failed to write sso audit entry");
		}
	}

	return {
		id: "wcws-sso",
		endpoints: {
			ssoStart: createAuthEndpoint(
				"/sso/start",
				{
					method: "GET",
					query: z.object({
						provider: z.string().min(1).max(64),
						next: z.string().max(512).optional(),
						mode: z.enum(["login", "link"]).optional(),
					}),
				},
				async (ctx) => {
					const facts = factsOf(ctx.headers ?? ctx.request?.headers);
					const mode = ctx.query.mode ?? "login";
					let linkUserId: string | null = null;
					if (mode === "link") {
						const current = await getSessionFromCtx(ctx);
						if (!current) throw ctx.redirect(errorUrl("invalid"));
						linkUserId = current.user.id;
					}
					try {
						const started = await startLogin(options, {
							providerId: ctx.query.provider,
							mode,
							linkUserId,
							returnTo: safeReturnTo(ctx.query.next),
						});
						ctx.setCookie(BINDER_COOKIE, started.binder, {
							...cookieOptions,
							maxAge: COOKIE_MAX_AGE_SEC,
						});
						throw ctx.redirect(started.authorizationUrl.toString());
					} catch (err) {
						if (!(err instanceof SsoFailure)) throw err;
						await audit(facts, {
							organizationId: err.context.organizationId ?? null,
							userId: linkUserId,
							label: null,
							action: "auth.login_failed",
							metadata: {
								method: "sso",
								providerId: err.context.providerId ?? null,
								reason: err.code,
								stage: "start",
							},
						});
						throw ctx.redirect(errorUrl(err.code));
					}
				},
			),

			ssoCallback: createAuthEndpoint(
				"/sso/callback",
				{
					method: "GET",
					query: z.object({
						code: z.string().max(4096).optional(),
						state: z.string().max(256).optional(),
						error: z.string().max(100).optional(),
					}),
				},
				async (ctx) => {
					const facts = factsOf(ctx.headers ?? ctx.request?.headers);
					const binder = ctx.getCookie(BINDER_COOKIE);
					// The binder is good for one callback, whatever the outcome.
					ctx.setCookie(BINDER_COOKIE, "", { ...cookieOptions, maxAge: 0 });

					let done: Awaited<ReturnType<typeof completeLogin>>;
					try {
						done = await completeLogin(
							options,
							{
								state: ctx.query.state,
								code: ctx.query.code,
								providerError: ctx.query.error,
								binder: binder ?? undefined,
							},
							facts,
						);
					} catch (err) {
						const failure = err instanceof SsoFailure ? err : null;
						if (!failure) log.error({ err }, "unexpected error during the sso callback");
						await audit(facts, {
							organizationId: failure?.context.organizationId ?? null,
							userId: failure?.context.userId ?? null,
							label: null,
							action: "auth.login_failed",
							metadata: {
								method: "sso",
								providerId: failure?.context.providerId ?? null,
								reason: failure?.code ?? "error",
							},
						});
						throw ctx.redirect(errorUrl(failure?.code ?? "invalid"));
					}

					if (done.mode === "link") {
						await audit(facts, {
							organizationId: done.organizationId,
							userId: done.userId,
							label: done.email,
							action: "auth.sso_linked",
							metadata: { providerId: done.providerId },
						});
						throw ctx.redirect("/settings/security?sso=linked");
					}

					const account = await ctx.context.internalAdapter.findUserById(done.userId);
					const session = account
						? await asSsoSession(() => ctx.context.internalAdapter.createSession(done.userId))
						: null;
					if (!account || !session) throw ctx.redirect(errorUrl("invalid"));
					await setSessionCookie(ctx, { session, user: account });
					await audit(facts, {
						organizationId: done.organizationId,
						userId: done.userId,
						label: done.email,
						action: "auth.login",
						metadata: { method: "sso", providerId: done.providerId, provisioned: done.provisioned },
					});
					if (done.roleChangedTo) {
						await audit(facts, {
							organizationId: done.organizationId,
							userId: done.userId,
							label: done.email,
							action: "member.role_change",
							metadata: { via: "sso", providerId: done.providerId, role: done.roleChangedTo },
						});
					}
					throw ctx.redirect(done.returnTo);
				},
			),
		},
	} satisfies BetterAuthPlugin;
}
