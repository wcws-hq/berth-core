import { organization, ssoIdentity, ssoProvider } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import { AppError, newId } from "@wcws/shared";
import { and, asc, count, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
	audit,
	authedProcedure,
	type OrgContext,
	orgProcedure,
	publicProcedure,
	router,
} from "../../trpc";
import { found, iso } from "../../util";
import { assertCanAssignRole } from "../org/service";

import {
	allowsPrivateProviders,
	ClientSecretSchema,
	type DiscoveryOutcome,
	discoverForSave,
	enabledProviderCount,
	getSsoSettings,
	hasLocalLogin,
	linkedProviderIds,
	normalizeEmail,
	ProviderFieldsSchema,
	redirectUriFor,
	roleExistsForSso,
	saveSsoSettings,
	sealClientSecret,
	toDto,
} from "./service";

const log = getLogger("sso");

const Id = z.object({ id: z.string().min(1).max(64) });
const fields = ProviderFieldsSchema.shape;

/** PATCH shape: only the keys that are sent. Defaulted fields are unwrapped so an omitted key keeps its stored value. */
const ProviderPatchSchema = z.object({
	name: fields.name.optional(),
	issuer: fields.issuer.optional(),
	clientId: fields.clientId.optional(),
	scopes: fields.scopes.unwrap().optional(),
	allowedDomains: fields.allowedDomains.optional(),
	defaultRole: fields.defaultRole.optional(),
	groupsClaim: fields.groupsClaim.unwrap().optional(),
	roleMappings: fields.roleMappings.unwrap().optional(),
	enabled: fields.enabled.unwrap().optional(),
});

async function identityCounts(
	db: Parameters<typeof enabledProviderCount>[0],
	ids: readonly string[],
): Promise<Map<string, number>> {
	if (ids.length === 0) return new Map();
	const rows = await db
		.select({ providerId: ssoIdentity.providerId, n: count() })
		.from(ssoIdentity)
		.where(inArray(ssoIdentity.providerId, [...ids]))
		.groupBy(ssoIdentity.providerId);
	return new Map(rows.map((r) => [r.providerId, r.n]));
}

async function assertRolesExist(
	db: Parameters<typeof roleExistsForSso>[0],
	organizationId: string,
	roles: readonly string[],
): Promise<void> {
	for (const role of new Set(roles)) {
		if (!(await roleExistsForSso(db, organizationId, role))) {
			throw new AppError("BAD_REQUEST", `The role "${role}" does not exist in this organization.`);
		}
	}
}

/**
 * A provider hands out roles on behalf of the person who saves it, so they may only name roles they could assign
 * themselves (the same rule as an invitation or a role change): no permission they do not hold, and never `owner`.
 */
async function assertCanGrantRoles(ctx: OrgContext, roles: readonly string[]): Promise<void> {
	for (const role of new Set(roles)) await assertCanAssignRole(ctx, role);
}

export const ssoRouter = router({
	/**
	 * What the sign-in screen needs and no more: names and ids (the start URL takes the id), never organizations, issuers
	 * or client ids. Without an email that is the providers of the instance operator organization, the one that owns this
	 * sign-in page. With the email being typed, also the providers that accept that email's domain, so a person at another
	 * organization finds their own button without anyone's provider names being listed to strangers. Rate limited per
	 * address: it is reachable before anyone has signed in.
	 */
	providers: publicProcedure
		.meta({ rateLimit: { name: "sso.providers", max: 60, windowSec: 60 } })
		.input(z.object({ email: z.string().max(254).optional() }).optional())
		.query(async ({ ctx, input }) => {
			const domain = input?.email ? normalizeEmail(input.email)?.domain : undefined;
			const acceptsDomain =
				domain === undefined
					? sql`false`
					: sql`${ssoProvider.allowedDomains} @> ${JSON.stringify([domain])}::jsonb`;
			const rows = await ctx.deps.db
				.select({ id: ssoProvider.id, name: ssoProvider.name })
				.from(ssoProvider)
				.innerJoin(organization, eq(organization.id, ssoProvider.organizationId))
				.where(
					and(eq(ssoProvider.enabled, true), or(eq(organization.isOperator, true), acceptsDomain)),
				)
				.orderBy(asc(ssoProvider.name))
				.limit(20);
			return { providers: rows };
		}),

	/** Providers of the organization, the enforce switch and the redirect URI an admin registers at the identity provider. */
	list: orgProcedure("sso", "read").query(async ({ ctx }) => {
		const rows = await ctx.repo.query(ssoProvider, {
			orderBy: [asc(ssoProvider.name)],
			limit: 100,
		});
		const counts = await identityCounts(
			ctx.deps.db,
			rows.map((r) => r.id),
		);
		const settings = await getSsoSettings(ctx.deps.db, ctx.org.orgId);
		return {
			items: rows.map(({ clientSecret: _secret, ...r }) => toDto(r, counts.get(r.id) ?? 0)),
			enforce: settings.enforce,
			redirectUri: redirectUriFor(ctx.deps.config.baseUrl),
			allowPrivate: await allowsPrivateProviders(ctx.deps.db, ctx.org.orgId),
		};
	}),

	/**
	 * Discovery is run now, so a provider that cannot be reached or that states another issuer is refused up front, and the
	 * host of its token endpoint is pinned: the client secret is only ever sent there.
	 */
	create: orgProcedure("sso", "create")
		.meta({ rateLimit: { name: "sso.create", max: 20, windowSec: 60 } })
		.input(ProviderFieldsSchema.extend({ clientSecret: ClientSecretSchema }))
		.mutation(async ({ ctx, input }) => {
			const { clientSecret, ...config } = input;
			await assertRolesExist(ctx.deps.db, ctx.org.orgId, [
				config.defaultRole,
				...config.roleMappings.map((m) => m.role),
			]);
			await assertCanGrantRoles(ctx, [
				config.defaultRole,
				...config.roleMappings.map((m) => m.role),
			]);
			const discovered = await discoverForSave(ctx.deps.db, ctx.org.orgId, config.issuer);
			return ctx.withTx(async (tx, repo) => {
				const id = newId("sso");
				const { clientSecret: _stored, ...row } = await repo.insert(ssoProvider, {
					id,
					...config,
					clientSecret: sealClientSecret(ctx.deps.keyring, id, clientSecret),
					tokenHost: discovered.tokenHost,
					createdBy: ctx.user.id,
					rolesSetBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "sso.provider_create",
						resourceType: "ssoProvider",
						resourceId: id,
						resourceName: row.name,
						metadata: {
							issuer: row.issuer,
							allowedDomains: row.allowedDomains,
							defaultRole: row.defaultRole,
						},
					},
					tx,
				);
				return toDto(row, 0);
			});
		}),

	/**
	 * A secret and an issuer belong together: changing the issuer needs the secret again, so a stored secret is never
	 * sent to an identity provider an admin did not hand it to. `repin` approves a token endpoint that moved to another
	 * host, after the admin has looked at the test result.
	 */
	update: orgProcedure("sso", "update")
		.meta({ rateLimit: { name: "sso.update", max: 30, windowSec: 60 } })
		.input(
			Id.extend({
				...ProviderPatchSchema.shape,
				clientSecret: ClientSecretSchema.optional(),
				repin: z.boolean().optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const existing = found(
				await ctx.repo.selectOne(ssoProvider, eq(ssoProvider.id, input.id)),
				"Provider",
			);
			const next = {
				name: input.name ?? existing.name,
				issuer: input.issuer ?? existing.issuer,
				clientId: input.clientId ?? existing.clientId,
				scopes: input.scopes ?? existing.scopes,
				allowedDomains: input.allowedDomains ?? existing.allowedDomains,
				defaultRole: input.defaultRole ?? existing.defaultRole,
				groupsClaim: input.groupsClaim ?? existing.groupsClaim,
				roleMappings: input.roleMappings ?? existing.roleMappings,
				enabled: input.enabled ?? existing.enabled,
			};
			const issuerChanged = next.issuer !== existing.issuer;
			if (issuerChanged && input.clientSecret === undefined) {
				throw new AppError("BAD_REQUEST", "Enter the client secret again when the issuer changes.");
			}
			if (next.clientId !== existing.clientId && input.clientSecret === undefined) {
				throw new AppError(
					"BAD_REQUEST",
					"Enter the client secret again when the client id changes.",
				);
			}
			const rolesChanged =
				JSON.stringify([next.defaultRole, next.roleMappings]) !==
				JSON.stringify([existing.defaultRole, existing.roleMappings]);
			// Saving other settings never needs the roles; changing what the provider hands out does.
			if (rolesChanged) {
				await assertRolesExist(ctx.deps.db, ctx.org.orgId, [
					next.defaultRole,
					...next.roleMappings.map((m) => m.role),
				]);
				await assertCanGrantRoles(ctx, [next.defaultRole, ...next.roleMappings.map((m) => m.role)]);
			}
			let discovered: DiscoveryOutcome | null = null;
			if (issuerChanged || input.clientSecret !== undefined || input.repin === true) {
				discovered = await discoverForSave(ctx.deps.db, ctx.org.orgId, next.issuer);
			}
			return ctx.withTx(async (tx, repo) => {
				if (
					existing.enabled &&
					!next.enabled &&
					(await getSsoSettings(tx, ctx.org.orgId)).enforce
				) {
					if ((await enabledProviderCount(tx, ctx.org.orgId, existing.id)) === 0) {
						throw new AppError(
							"CONFLICT",
							"Single sign-on is enforced and this is the only enabled provider. Turn enforcement off first.",
						);
					}
				}
				const [updated] = await repo.update(
					ssoProvider,
					{
						...next,
						...(input.clientSecret === undefined
							? {}
							: {
									clientSecret: sealClientSecret(ctx.deps.keyring, existing.id, input.clientSecret),
								}),
						...(discovered === null ? {} : { tokenHost: discovered.tokenHost }),
						...(discovered === null && input.clientSecret === undefined
							? {}
							: { lastTestAt: null, lastTestOk: null, lastTestMessage: null }),
						...(rolesChanged ? { rolesSetBy: ctx.user.id } : {}),
						updatedAt: new Date(),
					},
					eq(ssoProvider.id, existing.id),
				);
				const { clientSecret: _stored, ...row } = found(updated, "Provider");
				const changed = (Object.keys(next) as (keyof typeof next)[]).filter(
					(k) => JSON.stringify(next[k]) !== JSON.stringify(existing[k]),
				);
				await audit.record(
					ctx,
					{
						action: "sso.provider_update",
						resourceType: "ssoProvider",
						resourceId: existing.id,
						resourceName: row.name,
						metadata: {
							changed: [
								...changed,
								...(input.clientSecret === undefined ? [] : ["clientSecret"]),
								...(discovered !== null && discovered.tokenHost !== existing.tokenHost
									? ["tokenHost"]
									: []),
							],
						},
					},
					tx,
				);
				const counts = await identityCounts(tx, [row.id]);
				return toDto(row, counts.get(row.id) ?? 0);
			});
		}),

	/** Removing a provider unlinks the people who signed in through it; their accounts stay. */
	delete: orgProcedure("sso", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(ssoProvider, eq(ssoProvider.id, input.id)),
					"Provider",
				);
				if (
					existing.enabled &&
					(await getSsoSettings(tx, ctx.org.orgId)).enforce &&
					(await enabledProviderCount(tx, ctx.org.orgId, existing.id)) === 0
				) {
					throw new AppError(
						"CONFLICT",
						"Single sign-on is enforced and this is the only enabled provider. Turn enforcement off first.",
					);
				}
				await repo.remove(ssoProvider, eq(ssoProvider.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "sso.provider_delete",
						resourceType: "ssoProvider",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { issuer: existing.issuer },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	/**
	 * Fetches the discovery document and the key set, and checks the issuer, the endpoints and the keys. For a saved
	 * provider (`id`) it also compares the token endpoint's host with the pinned one and keeps the outcome on the row; for
	 * a form that is not saved yet (`issuer`) nothing is stored. No credentials are sent anywhere.
	 */
	test: orgProcedure("sso", "test")
		.meta({ rateLimit: { name: "sso.test", max: 20, windowSec: 60 } })
		.input(
			z
				.object({ id: z.string().min(1).max(64).optional(), issuer: fields.issuer.optional() })
				.refine(
					(v) => (v.id === undefined) !== (v.issuer === undefined),
					"Send either id or issuer",
				),
		)
		.mutation(async ({ ctx, input }) => {
			const row = input.id
				? found(await ctx.repo.selectOne(ssoProvider, eq(ssoProvider.id, input.id)), "Provider")
				: null;
			const issuer = row?.issuer ?? input.issuer ?? "";
			let outcome: { ok: boolean; message: string; tokenHost: string | null; signingKeys: number };
			try {
				const result = await discoverForSave(ctx.deps.db, ctx.org.orgId, issuer);
				const moved = row !== null && row.tokenHost !== result.tokenHost;
				outcome = {
					ok: !moved,
					message: moved
						? `The token endpoint is now on ${result.tokenHost}, not ${row.tokenHost}. Review it and approve the new host before people can sign in again.`
						: `Discovery works. Token endpoint on ${result.tokenHost}, ${result.signingKeys} signing ${result.signingKeys === 1 ? "key" : "keys"}.`,
					tokenHost: result.tokenHost,
					signingKeys: result.signingKeys,
				};
			} catch (err) {
				if (!(err instanceof AppError)) log.warn({ err }, "provider test failed unexpectedly");
				outcome = {
					ok: false,
					message: scrubString(
						err instanceof AppError ? err.message : "The identity provider could not be reached.",
					),
					tokenHost: null,
					signingKeys: 0,
				};
			}
			if (row) {
				await ctx.withTx(async (tx, repo) => {
					await repo.update(
						ssoProvider,
						{ lastTestAt: new Date(), lastTestOk: outcome.ok, lastTestMessage: outcome.message },
						eq(ssoProvider.id, row.id),
					);
					await audit.record(
						ctx,
						{
							action: "sso.provider_test",
							resourceType: "ssoProvider",
							resourceId: row.id,
							resourceName: row.name,
							metadata: { ok: outcome.ok },
						},
						tx,
					);
				});
			}
			return outcome;
		}),

	/**
	 * Requires SSO for everyone who is not an owner. Turning it on is refused unless a provider is enabled and the person
	 * turning it on can still get in afterwards: an owner (who keeps the password) or someone with a linked identity.
	 */
	setEnforce: orgProcedure("sso", "update")
		.meta({ rateLimit: { name: "sso.enforce", max: 20, windowSec: 60 } })
		.input(z.object({ enforce: z.boolean() }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx) => {
				const before = await getSsoSettings(tx, ctx.org.orgId);
				if (input.enforce && !before.enforce) {
					if ((await enabledProviderCount(tx, ctx.org.orgId)) === 0) {
						throw new AppError(
							"BAD_REQUEST",
							"Add and enable an identity provider before enforcing single sign-on.",
						);
					}
					if (ctx.org.role !== "owner") {
						const mine = await tx
							.select({ id: ssoIdentity.id })
							.from(ssoIdentity)
							.innerJoin(ssoProvider, eq(ssoProvider.id, ssoIdentity.providerId))
							.where(
								and(
									eq(ssoIdentity.userId, ctx.user.id),
									eq(ssoProvider.organizationId, ctx.org.orgId),
									eq(ssoProvider.enabled, true),
								),
							)
							.limit(1);
						if (mine.length === 0) {
							throw new AppError(
								"POLICY_VIOLATION",
								"Sign in once through a provider first (Account security, Single sign-on). Otherwise enforcing it would lock you out.",
							);
						}
					}
				}
				await saveSsoSettings(tx, ctx.org.orgId, { enforce: input.enforce });
				await audit.record(
					ctx,
					{
						action: "sso.enforce_update",
						resourceType: "organization",
						resourceId: ctx.org.orgId,
						resourceName: ctx.org.name,
						metadata: { enforce: input.enforce, was: before.enforce },
					},
					tx,
				);
				return { enforce: input.enforce };
			}),
		),

	/** The providers of the caller's organizations, and which of them the caller has linked. */
	myIdentities: authedProcedure.query(async ({ ctx }) => {
		const orgs = ctx.memberships.map((m) => m.orgId);
		if (orgs.length === 0) return { items: [], canUnlink: false };
		const [providers, linked] = await Promise.all([
			ctx.deps.db
				.select({ id: ssoProvider.id, name: ssoProvider.name })
				.from(ssoProvider)
				.where(and(eq(ssoProvider.enabled, true), inArray(ssoProvider.organizationId, orgs)))
				.orderBy(asc(ssoProvider.name)),
			ctx.deps.db
				.select({
					providerId: ssoIdentity.providerId,
					email: ssoIdentity.email,
					lastLoginAt: ssoIdentity.lastLoginAt,
				})
				.from(ssoIdentity)
				.where(eq(ssoIdentity.userId, ctx.user.id)),
		]);
		const byProvider = new Map(linked.map((l) => [l.providerId, l]));
		return {
			items: providers.map((p) => {
				const identity = byProvider.get(p.id);
				return {
					providerId: p.id,
					name: p.name,
					linked: identity !== undefined,
					email: identity?.email ?? null,
					lastLoginAt: identity?.lastLoginAt ? iso(identity.lastLoginAt) : null,
				};
			}),
			canUnlink: await hasLocalLogin(ctx.deps.db, ctx.user.id),
		};
	}),

	/** Refused for someone whose only way in is the provider. */
	unlink: authedProcedure
		.meta({ rateLimit: { name: "sso.unlink", max: 20, windowSec: 60 } })
		.input(z.object({ providerId: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const linked = await linkedProviderIds(ctx.deps.db, ctx.user.id);
			if (!linked.has(input.providerId))
				throw new AppError("NOT_FOUND", "That provider is not linked to your account.");
			if (!(await hasLocalLogin(ctx.deps.db, ctx.user.id))) {
				throw new AppError(
					"POLICY_VIOLATION",
					"This provider is your only way to sign in. Add a passkey first.",
				);
			}
			const orgId = ctx.org?.orgId ?? null;
			await ctx.deps.db.transaction(async (tx) => {
				await tx
					.delete(ssoIdentity)
					.where(
						and(eq(ssoIdentity.userId, ctx.user.id), eq(ssoIdentity.providerId, input.providerId)),
					);
				await audit.record(
					ctx,
					{
						action: "auth.sso_unlinked",
						resourceType: "user",
						resourceId: ctx.user.id,
						metadata: { providerId: input.providerId, organizationId: orgId },
					},
					tx,
				);
			});
			return { ok: true as const };
		}),
});
