import type { Keyring } from "@wcws/crypto";
import {
	appendAudit,
	type Database,
	member,
	ssoIdentity,
	ssoLogin,
	ssoProvider,
	toEnvelope,
	user,
} from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import { AppError, newId } from "@wcws/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import { resolvePermissions } from "../../access";
import type { Config } from "../../config";
import type { OutboundFetch } from "../../safe-fetch";
import {
	base64urlRandom,
	buildAuthorizationUrl,
	discover,
	exchangeCode,
	type IdTokenClaims,
	type OidcMetadata,
	type OutboundPolicy,
	safeEqual,
	sha256HexOf,
	verifyIdToken,
} from "./oidc";
import {
	allowsPrivateProviders,
	codeVerifierAad,
	mappedRole,
	normalizeEmail,
	normalizeScopes,
	openClientSecret,
	redirectUriFor,
	roleExistsForSso,
} from "./service";

const log = getLogger("sso");

const LOGIN_TTL_MS = 10 * 60_000;

export type SsoDeps = { db: Database; keyring: Keyring; config: Config; fetcher?: OutboundFetch };

/** Coarse, user-safe reasons. The sign-in page maps each one to a sentence; details only go to the log and the audit trail. */
export type SsoErrorCode =
	| "invalid"
	| "denied"
	| "disabled"
	| "provider"
	| "endpoint"
	| "unverified"
	| "domain"
	| "exists"
	| "removed"
	| "mismatch"
	| "role";

export class SsoFailure extends Error {
	constructor(
		readonly code: SsoErrorCode,
		message: string,
		readonly context: { providerId?: string; organizationId?: string; userId?: string } = {},
	) {
		super(message);
		this.name = "SsoFailure";
	}
}

export type RequestFacts = {
	ip: string | null;
	userAgent: string | null;
	requestId: string | null;
};

/** Any origin works as the base: the point is to see where a value would go once a browser resolves it. */
const RETURN_BASE = new URL("https://berth.invalid");

/**
 * A same-site path (with its query and fragment) or `/`. The value is resolved the way a browser resolves a
 * redirect target and must stay on the same origin: control characters (a TAB inside `/\t/host` is dropped by
 * browsers, leaving `//host`), backslashes, other schemes, `//host` and a `//host` that only appears once dot
 * segments are removed all fall back to `/`. API paths are never a destination.
 */
export function safeReturnTo(next: string | undefined): string {
	if (
		!next?.startsWith("/") ||
		[...next].some((ch) => ch === "\\" || ch.charCodeAt(0) <= 0x1f || ch.charCodeAt(0) === 0x7f)
	) {
		return "/";
	}
	let resolved: URL;
	try {
		resolved = new URL(next, RETURN_BASE);
	} catch {
		return "/";
	}
	if (resolved.origin !== RETURN_BASE.origin) return "/";
	const target = `${resolved.pathname}${resolved.search}${resolved.hash}`;
	if (target.startsWith("//") || resolved.pathname.startsWith("/api/")) return "/";
	return target;
}

/**
 * The first of `roles` the provider may hand out now: it exists for single sign-on (never `owner`) and the person who
 * last set the provider's roles is still a member holding every permission of it. Without such a person (they left
 * the organization or their account is gone) nothing is granted until an admin saves the provider again.
 */
async function firstGrantableRole(
	db: Database,
	provider: Provider,
	roles: readonly (string | null)[],
): Promise<string | null> {
	const setter = provider.rolesSetBy
		? (
				await db
					.select({ role: member.role })
					.from(member)
					.where(
						and(
							eq(member.userId, provider.rolesSetBy),
							eq(member.organizationId, provider.organizationId),
						),
					)
					.limit(1)
			)[0]
		: undefined;
	if (!setter) return null;
	const held = await resolvePermissions(db, provider.organizationId, setter.role);
	for (const role of roles) {
		if (role === null || !(await roleExistsForSso(db, provider.organizationId, role))) continue;
		const needed = await resolvePermissions(db, provider.organizationId, role);
		if ([...needed].every((p) => held.has(p))) return role;
	}
	return null;
}

const policyOf = async (deps: SsoDeps, organizationId: string): Promise<OutboundPolicy> => ({
	allowPrivate: await allowsPrivateProviders(deps.db, organizationId),
	...(deps.fetcher ? { fetcher: deps.fetcher } : {}),
});

/* ------------------------------------------------------------------ start */

export type StartedLogin = {
	authorizationUrl: URL;
	binder: string;
	organizationId: string;
	providerId: string;
};

/**
 * Begin an authorization-code flow with PKCE. The state that travels through the provider and the binder that stays in
 * the browser (a cookie) are random and independent; only hashes are stored, the code verifier as an envelope.
 */
export async function startLogin(
	deps: SsoDeps,
	input: {
		providerId: string;
		mode: "login" | "link";
		linkUserId: string | null;
		returnTo: string;
	},
): Promise<StartedLogin> {
	const provider = (
		await deps.db.select().from(ssoProvider).where(eq(ssoProvider.id, input.providerId)).limit(1)
	)[0];
	if (!provider?.enabled) {
		throw new SsoFailure("disabled", "The provider does not exist or is turned off.", {
			providerId: input.providerId,
		});
	}
	const context = { providerId: provider.id, organizationId: provider.organizationId };
	let meta: OidcMetadata;
	try {
		meta = await discover(provider.issuer, await policyOf(deps, provider.organizationId));
	} catch (err) {
		log.warn(
			{ err: err instanceof Error ? err.message : String(err), providerId: provider.id },
			"discovery failed",
		);
		throw new SsoFailure("provider", "The identity provider could not be reached.", context);
	}
	const state = base64urlRandom(32);
	const nonce = base64urlRandom(24);
	const codeVerifier = base64urlRandom(48);
	const binder = base64urlRandom(32);
	const id = sha256HexOf(state);
	await deps.db.delete(ssoLogin).where(lt(ssoLogin.expiresAt, new Date()));
	await deps.db.insert(ssoLogin).values({
		id,
		providerId: provider.id,
		binderHash: sha256HexOf(binder),
		nonce,
		codeVerifier: toEnvelope(deps.keyring.encrypt(codeVerifier, codeVerifierAad(id))),
		mode: input.mode,
		linkUserId: input.linkUserId,
		returnTo: input.returnTo,
		expiresAt: new Date(Date.now() + LOGIN_TTL_MS),
	});
	const authorizationUrl = buildAuthorizationUrl(meta, {
		clientId: provider.clientId,
		redirectUri: redirectUriFor(deps.config.baseUrl),
		scopes: normalizeScopes(provider.scopes),
		state,
		nonce,
		codeVerifier,
	});
	return {
		authorizationUrl,
		binder,
		providerId: provider.id,
		organizationId: provider.organizationId,
	};
}

/* ------------------------------------------------------------------ complete */

export type CompletedLogin = {
	userId: string;
	email: string;
	providerId: string;
	organizationId: string;
	returnTo: string;
	mode: "login" | "link";
	provisioned: boolean;
	/** Set when a group mapping changed the member's role at this login. */
	roleChangedTo: string | null;
};

/**
 * Finish the flow. In order: the state is consumed (single use), the binder cookie has to belong to it, the provider
 * must still be enabled, the code is redeemed with PKCE, the ID token is validated (signature, issuer, audience, expiry,
 * nonce), the email has to be verified and on the allowlist, and only then is a person found, linked or created.
 */
export async function completeLogin(
	deps: SsoDeps,
	input: {
		state: string | undefined;
		code: string | undefined;
		providerError: string | undefined;
		binder: string | undefined;
	},
	request: RequestFacts,
): Promise<CompletedLogin> {
	if (!input.state) throw new SsoFailure("invalid", "The callback carried no state.");
	// One statement both reads and removes the row: a state can never be redeemed twice, even concurrently.
	const [pending] = await deps.db
		.delete(ssoLogin)
		.where(eq(ssoLogin.id, sha256HexOf(input.state)))
		.returning();
	if (!pending || pending.expiresAt.getTime() < Date.now()) {
		throw new SsoFailure("invalid", "The sign-in is unknown or expired.");
	}
	if (!input.binder || !safeEqual(sha256HexOf(input.binder), pending.binderHash)) {
		throw new SsoFailure("invalid", "The sign-in did not start in this browser.", {
			providerId: pending.providerId,
		});
	}
	const provider = (
		await deps.db.select().from(ssoProvider).where(eq(ssoProvider.id, pending.providerId)).limit(1)
	)[0];
	if (!provider?.enabled)
		throw new SsoFailure("disabled", "The provider is turned off.", {
			providerId: pending.providerId,
		});
	const context = { providerId: provider.id, organizationId: provider.organizationId };
	if (input.providerError) {
		throw new SsoFailure(
			input.providerError === "access_denied" ? "denied" : "provider",
			"The identity provider reported an error.",
			context,
		);
	}
	if (!input.code) throw new SsoFailure("invalid", "The callback carried no code.", context);

	const policy = await policyOf(deps, provider.organizationId);
	const redirectUri = redirectUriFor(deps.config.baseUrl);
	let claims: IdTokenClaims;
	try {
		const meta = await discover(provider.issuer, policy);
		const idToken = await exchangeCode(
			meta,
			{
				clientId: provider.clientId,
				clientSecret: openClientSecret(deps.keyring, provider),
				approvedHost: provider.tokenHost,
				code: input.code,
				redirectUri,
				codeVerifier: deps.keyring.decrypt(pending.codeVerifier, codeVerifierAad(pending.id)),
			},
			policy,
		);
		claims = await verifyIdToken(
			idToken,
			meta,
			{
				issuer: provider.issuer,
				clientId: provider.clientId,
				nonce: pending.nonce,
				groupsClaim: provider.groupsClaim,
			},
			policy,
		);
	} catch (err) {
		const code =
			err instanceof AppError && err.code === "POLICY_VIOLATION" ? "endpoint" : "invalid";
		log.warn(
			{
				providerId: provider.id,
				reason: scrubString(err instanceof Error ? err.message : String(err)),
			},
			"sign-in refused",
		);
		throw new SsoFailure(
			code,
			err instanceof Error ? scrubString(err.message) : "The sign-in failed.",
			context,
		);
	}

	if (!claims.emailVerified || !claims.email) {
		throw new SsoFailure(
			"unverified",
			"The provider did not vouch for a verified email address.",
			context,
		);
	}
	const email = normalizeEmail(claims.email);
	if (!email)
		throw new SsoFailure(
			"invalid",
			"The provider returned an email address that is not valid.",
			context,
		);
	if (!provider.allowedDomains.includes(email.domain)) {
		throw new SsoFailure(
			"domain",
			`The email domain ${email.domain} is not allowed for this provider.`,
			context,
		);
	}

	const requested = mappedRole(claims.groups, provider.roleMappings);
	const outcome =
		pending.mode === "link"
			? await linkIdentity(
					deps,
					provider,
					pending.linkUserId,
					claims.subject,
					email.address,
					context,
				)
			: await loginOrProvision(deps, provider, claims, email.address, requested, request, context);
	return {
		...outcome,
		email: email.address,
		providerId: provider.id,
		organizationId: provider.organizationId,
		returnTo: pending.returnTo,
		mode: pending.mode === "link" ? "link" : "login",
	};
}

type Provider = typeof ssoProvider.$inferSelect;
type Context = NonNullable<SsoFailure["context"]>;
type Outcome = Pick<CompletedLogin, "userId" | "provisioned" | "roleChangedTo">;

/** A signed-in person adds this provider to their own account. The identity's verified email has to be theirs. */
async function linkIdentity(
	deps: SsoDeps,
	provider: Provider,
	userId: string | null,
	subject: string,
	email: string,
	context: Context,
): Promise<Outcome> {
	const account = userId
		? (await deps.db.select().from(user).where(eq(user.id, userId)).limit(1))[0]
		: undefined;
	if (!account) throw new SsoFailure("invalid", "The account to link no longer exists.", context);
	const inOrg = (
		await deps.db
			.select({ id: member.id })
			.from(member)
			.where(and(eq(member.userId, account.id), eq(member.organizationId, provider.organizationId)))
			.limit(1)
	)[0];
	if (!inOrg)
		throw new SsoFailure("removed", "The account is not a member of the provider's organization.", {
			...context,
			userId: account.id,
		});
	if (account.email.toLowerCase() !== email) {
		throw new SsoFailure("mismatch", "The identity's email is not the email of the account.", {
			...context,
			userId: account.id,
		});
	}
	const taken = (
		await deps.db
			.select({ userId: ssoIdentity.userId })
			.from(ssoIdentity)
			.where(and(eq(ssoIdentity.providerId, provider.id), eq(ssoIdentity.subject, subject)))
			.limit(1)
	)[0];
	if (taken && taken.userId !== account.id) {
		throw new SsoFailure("exists", "That identity is already linked to another account.", {
			...context,
			userId: account.id,
		});
	}
	if (!taken) {
		await deps.db
			.insert(ssoIdentity)
			.values({
				id: newId("ssi"),
				providerId: provider.id,
				userId: account.id,
				subject,
				email,
				lastLoginAt: new Date(),
			})
			.onConflictDoNothing();
	}
	return { userId: account.id, provisioned: false, roleChangedTo: null };
}

async function loginOrProvision(
	deps: SsoDeps,
	provider: Provider,
	claims: { subject: string; name: string | null },
	email: string,
	requestedRole: string | null,
	request: RequestFacts,
	context: Context,
): Promise<Outcome> {
	const identity = (
		await deps.db
			.select()
			.from(ssoIdentity)
			.where(and(eq(ssoIdentity.providerId, provider.id), eq(ssoIdentity.subject, claims.subject)))
			.limit(1)
	)[0];

	if (identity) {
		const membership = (
			await deps.db
				.select()
				.from(member)
				.where(
					and(
						eq(member.userId, identity.userId),
						eq(member.organizationId, provider.organizationId),
					),
				)
				.limit(1)
		)[0];
		// Someone an admin removed does not come back by signing in again.
		if (!membership) {
			throw new SsoFailure("removed", "The account is no longer a member of the organization.", {
				...context,
				userId: identity.userId,
			});
		}
		await deps.db
			.update(ssoIdentity)
			.set({ email, lastLoginAt: new Date() })
			.where(eq(ssoIdentity.id, identity.id));
		let roleChangedTo: string | null = null;
		// A group mapping an admin configured may move a member between roles; an owner is never touched.
		if (requestedRole && membership.role !== "owner" && membership.role !== requestedRole) {
			if ((await firstGrantableRole(deps.db, provider, [requestedRole])) !== null) {
				await deps.db
					.update(member)
					.set({ role: requestedRole })
					.where(eq(member.id, membership.id));
				roleChangedTo = requestedRole;
			} else {
				log.warn(
					{ providerId: provider.id, role: requestedRole },
					"group mapping not applied: the role does not exist or its setter no longer holds it",
				);
			}
		}
		return { userId: identity.userId, provisioned: false, roleChangedTo };
	}

	// Never join an existing account by email: that would let anyone who controls an address at the provider take it over.
	// Compared without regard to case: an account created with a differently cased address is still that address.
	const existing = (
		await deps.db
			.select({ id: user.id })
			.from(user)
			.where(sql`lower(${user.email}) = ${email}`)
			.limit(1)
	)[0];
	if (existing) {
		throw new SsoFailure(
			"exists",
			"An account with this email already exists and is not linked to this provider.",
			{ ...context, userId: existing.id },
		);
	}

	// The role comes from the admin's configuration: the mapping if it matched, else the default. A role that no longer
	// exists, or that the person who set it up no longer holds, is never guessed around.
	const role = await firstGrantableRole(deps.db, provider, [requestedRole, provider.defaultRole]);
	if (role === null) {
		throw new SsoFailure(
			"role",
			"The provider's default role does not exist anymore, or the person who set it no longer holds it.",
			context,
		);
	}
	const userId = newId("usr");
	await deps.db.transaction(async (tx) => {
		await tx.insert(user).values({
			id: userId,
			name: claims.name ?? email.split("@")[0] ?? email,
			email,
			emailVerified: true,
			ssoOrganizationId: provider.organizationId,
		});
		await tx
			.insert(member)
			.values({ id: newId("mem"), organizationId: provider.organizationId, userId, role });
		await tx.insert(ssoIdentity).values({
			id: newId("ssi"),
			providerId: provider.id,
			userId,
			subject: claims.subject,
			email,
			lastLoginAt: new Date(),
		});
		await appendAudit(tx, {
			organizationId: provider.organizationId,
			actorType: "user",
			actorId: userId,
			actorLabel: email,
			action: "auth.sso_provisioned",
			resourceType: "user",
			resourceId: userId,
			resourceName: email,
			metadata: { providerId: provider.id, provider: provider.name, role },
			ip: request.ip,
			userAgent: request.userAgent,
			requestId: request.requestId,
		});
	});
	return { userId, provisioned: true, roleChangedTo: null };
}
