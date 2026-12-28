import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import type { Keyring } from "@wcws/crypto";
import {
	account,
	apikey,
	appendAudit,
	type Database,
	invitation,
	member,
	organization as organizationTable,
	passkey as passkeyTable,
	session,
	twoFactor as twoFactorTable,
	user,
	verification,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { organization, twoFactor } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Config } from "./config";
import { ssoPlugin } from "./modules/sso/plugin";
import { insideSsoSession, localLoginBlocked } from "./modules/sso/service";

const log = getLogger("auth");

/** Header the HTTP layer overwrites with the trusted client IP; Better Auth reads the IP from it. */
export const CLIENT_IP_HEADER = "x-wcws-client-ip";
const SESSION_COOKIE_PREFIX = "wcws";
const SSO_REQUIRED_CODE = "SSO_REQUIRED";
const SSO_REQUIRED_MESSAGE =
	"Your organization requires single sign-on. Use the provider button on the sign-in page.";

const ssoRequired = (error: APIError): boolean =>
	(error.body as { code?: unknown } | undefined)?.code === SSO_REQUIRED_CODE;

/**
 * Better Auth endpoints reachable over HTTP. Everything else (sign-up, organization management,
 * API key management, password reset) is closed: those flows go through audited tRPC procedures.
 */
const EXPOSED_AUTH_PATHS: RegExp[] = [
	/^\/ok$/,
	/^\/get-session$/,
	/^\/sign-in\/email$/,
	/^\/sign-out$/,
	/^\/change-password$/,
	/^\/update-user$/,
	/^\/list-sessions$/,
	/^\/revoke-session$/,
	/^\/revoke-sessions$/,
	/^\/revoke-other-sessions$/,
	/^\/two-factor\/(enable|disable|get-totp-uri|verify-totp|generate-backup-codes|verify-backup-code)$/,
	/^\/passkey\/(generate-register-options|verify-registration|generate-authenticate-options|verify-authentication|list-user-passkeys|delete-passkey|update-passkey)$/,
	// The OpenID Connect flow: a redirect to the provider and the callback it comes back to.
	/^\/sso\/(start|callback)$/,
];

export function isExposedAuthPath(path: string): boolean {
	return EXPOSED_AUTH_PATHS.some((re) => re.test(path));
}

/** `BETTER_AUTH_SECRET`, else a random secret generated once and stored 0600 under `keysDir`. */
export function loadAuthSecret(
	keysDir: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const fromEnv = env.BETTER_AUTH_SECRET;
	if (fromEnv) {
		if (fromEnv.length < 32) throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
		return fromEnv;
	}
	mkdirSync(keysDir, { recursive: true, mode: 0o700 });
	const path = join(keysDir, "auth.secret");
	if (!existsSync(path)) {
		writeFileSync(path, randomBytes(48).toString("base64url"), { mode: 0o600 });
	}
	chmodSync(path, 0o600);
	const secret = readFileSync(path, "utf8").trim();
	if (secret.length < 32) throw new Error(`${path} is corrupt (secret shorter than 32 characters)`);
	return secret;
}

async function firstOrgOf(db: Database, userId: string): Promise<string | null> {
	const row = (
		await db
			.select({ organizationId: member.organizationId })
			.from(member)
			.where(eq(member.userId, userId))
			.limit(1)
	)[0];
	return row?.organizationId ?? null;
}

export type AuthOptions = {
	config: Config;
	db: Database;
	/** Seals and opens the identity providers' client secrets. */
	keyring: Keyring;
	secret: string;
};

export function createAuth({ config, db, keyring, secret }: AuthOptions) {
	const baseOrigin = new URL(config.baseUrl);

	async function audit(
		ctxHeaders: Headers | undefined,
		entry: {
			action: string;
			userId: string | null;
			label: string | null;
			metadata?: Record<string, unknown>;
		},
	): Promise<void> {
		try {
			const orgId = entry.userId ? await firstOrgOf(db, entry.userId) : null;
			await appendAudit(db, {
				organizationId: orgId,
				actorType: entry.userId ? "user" : "system",
				actorId: entry.userId,
				actorLabel: entry.label,
				action: entry.action,
				resourceType: "user",
				resourceId: entry.userId,
				metadata: entry.metadata,
				ip: ctxHeaders?.get(CLIENT_IP_HEADER) ?? null,
				userAgent: ctxHeaders?.get("user-agent") ?? null,
				requestId: ctxHeaders?.get("x-request-id") ?? null,
			});
		} catch (err) {
			// An audit failure must not turn into an auth bypass or a hung login; it is loud in the logs.
			log.error({ err, action: entry.action }, "failed to write auth audit entry");
		}
	}

	return betterAuth({
		appName: "Berth",
		baseURL: config.baseUrl,
		basePath: "/api/auth",
		secret,
		trustedOrigins: config.trustedOrigins,
		database: drizzleAdapter(db, {
			provider: "pg",
			schema: {
				user,
				session,
				account,
				verification,
				organization: organizationTable,
				member,
				invitation,
				twoFactor: twoFactorTable,
				passkey: passkeyTable,
				apikey,
			},
		}),
		emailAndPassword: {
			enabled: true,
			// Accounts are created by setup.complete and invitations only.
			disableSignUp: true,
			requireEmailVerification: false,
			minPasswordLength: 12,
			maxPasswordLength: 128,
			revokeSessionsOnPasswordReset: true,
		},
		session: {
			expiresIn: 60 * 60 * 24 * 7,
			// Session expiry slides forward at most once a day; the token itself is rotated on sign-in.
			updateAge: 60 * 60 * 24,
			freshAge: 60 * 5,
		},
		advanced: {
			cookiePrefix: SESSION_COOKIE_PREFIX,
			useSecureCookies: config.secureCookies,
			defaultCookieAttributes: { httpOnly: true, sameSite: "strict", path: "/" },
			ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
		},
		// Rate limiting is done once, in the HTTP layer (src/http/rate-limit.ts).
		rateLimit: { enabled: false },
		plugins: [
			organization({ allowUserToCreateOrganization: false, creatorRole: "owner" }),
			// Failed verifications count against the account across challenges and factors.
			twoFactor({
				issuer: "Berth",
				accountLockout: { enabled: true, maxFailedAttempts: 5, durationSeconds: 900 },
			}),
			passkey({ rpID: baseOrigin.hostname, rpName: "Berth", origin: config.trustedOrigins }),
			apiKey({
				defaultPrefix: "wcws_",
				requireName: true,
				enableMetadata: true,
				rateLimit: { enabled: false },
			}),
			ssoPlugin({
				db,
				keyring,
				config,
				factsOf: (headers) => ({
					ip: headers?.get(CLIENT_IP_HEADER) ?? null,
					userAgent: headers?.get("user-agent") ?? null,
					requestId: headers?.get("x-request-id") ?? null,
				}),
			}),
		],
		// The one gate for "may this person get a session by a local credential": every creation of a session goes through
		// it, so a password, a passkey and a second factor are all covered, and only the single sign-on callback is exempt.
		databaseHooks: {
			session: {
				create: {
					before: async (newSession, hookContext) => {
						if (insideSsoSession() || !(await localLoginBlocked(db, newSession.userId))) return;
						const person = (
							await db.select().from(user).where(eq(user.id, newSession.userId)).limit(1)
						)[0];
						const headers = hookContext?.headers ?? hookContext?.request?.headers;
						await audit(headers, {
							action: "auth.login_failed",
							userId: newSession.userId,
							label: person?.email ?? null,
							metadata: {
								method:
									hookContext?.path === "/passkey/verify-authentication" ? "passkey" : "password",
								reason: "sso_required",
							},
						});
						throw new APIError("FORBIDDEN", {
							message: SSO_REQUIRED_MESSAGE,
							code: SSO_REQUIRED_CODE,
						});
					},
				},
			},
		},
		hooks: {
			// Sign-out destroys the session, so the user has to be read before the endpoint runs.
			before: createAuthMiddleware(async (ctx) => {
				if (ctx.path !== "/sign-out") return;
				const current = await getSessionFromCtx(ctx);
				if (current) {
					await audit(ctx.headers ?? ctx.request?.headers, {
						action: "auth.logout",
						userId: current.user.id,
						label: current.user.email,
					});
				}
			}),
			after: createAuthMiddleware(async (ctx) => {
				const headers = ctx.headers ?? ctx.request?.headers;
				const returned = ctx.context.returned;
				const failed = returned instanceof APIError;
				const body = (ctx.body ?? {}) as { email?: unknown };
				const email = typeof body.email === "string" ? body.email.toLowerCase() : null;
				// The session hook records a refusal for single sign-on itself, with the person known.
				const alreadyAudited = failed && ssoRequired(returned);
				switch (ctx.path) {
					case "/sign-in/email": {
						if (alreadyAudited) break;
						if (failed) {
							const user = email ? await ctx.context.internalAdapter.findUserByEmail(email) : null;
							await audit(headers, {
								action: "auth.login_failed",
								userId: user?.user.id ?? null,
								label: email,
								metadata: { method: "password", reason: returned.status },
							});
						} else if (ctx.context.newSession) {
							const u = ctx.context.newSession.user;
							await audit(headers, {
								action: "auth.login",
								userId: u.id,
								label: u.email,
								metadata: { method: "password" },
							});
						}
						break;
					}
					case "/passkey/verify-authentication": {
						if (alreadyAudited) break;
						if (failed) {
							await audit(headers, {
								action: "auth.login_failed",
								userId: null,
								label: null,
								metadata: { method: "passkey" },
							});
						} else if (ctx.context.newSession) {
							const u = ctx.context.newSession.user;
							await audit(headers, {
								action: "auth.login",
								userId: u.id,
								label: u.email,
								metadata: { method: "passkey" },
							});
						}
						break;
					}
					case "/two-factor/verify-totp":
					case "/two-factor/verify-backup-code": {
						// A pending 2FA login carries the two_factor cookie; enrolment is done with a live session.
						const loggingIn = (headers?.get("cookie") ?? "").includes(
							`${SESSION_COOKIE_PREFIX}.two_factor=`,
						);
						const u = ctx.context.newSession?.user;
						if (failed) {
							await audit(headers, {
								action: "auth.login_failed",
								userId: null,
								label: null,
								metadata: { method: "2fa" },
							});
						} else if (u && loggingIn) {
							await audit(headers, {
								action: "auth.login",
								userId: u.id,
								label: u.email,
								metadata: { method: "2fa" },
							});
						} else if (u && ctx.path === "/two-factor/verify-totp") {
							await audit(headers, { action: "auth.2fa_enabled", userId: u.id, label: u.email });
						}
						break;
					}
					case "/passkey/verify-registration": {
						const current = failed ? null : await getSessionFromCtx(ctx);
						if (current) {
							await audit(headers, {
								action: "auth.passkey_added",
								userId: current.user.id,
								label: current.user.email,
							});
						}
						break;
					}
					default:
						break;
				}
			}),
		},
	});
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Create a password account without going through the (closed) sign-up endpoint. Used by
 * setup.complete and invitation registration, which are the only ways accounts come into being.
 */
export async function createPasswordUser(
	auth: Auth,
	input: { name: string; email: string; password: string },
): Promise<{ id: string; email: string; name: string }> {
	const ctx = await auth.$context;
	const email = input.email.toLowerCase();
	const hash = await ctx.password.hash(input.password);
	const user = await ctx.internalAdapter.createUser(
		{ email, name: input.name, emailVerified: false },
		{ method: "email-password" },
	);
	await ctx.internalAdapter.createAccount({
		userId: user.id,
		providerId: "credential",
		accountId: user.id,
		password: hash,
	});
	return { id: user.id, email: user.email, name: user.name };
}
