import { invitation, organization, session, user } from "@wcws/db";
import { ALL_PERMISSIONS, AppError, isPermission, type Permission, RESOURCES } from "@wcws/shared";
import { and, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { type Context, keyOrgId, parseKeyPermissions } from "../../context";
import { visiblePermissions } from "../../operator";
import { audit, authedProcedure, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { ssoBoundOrganizationId } from "../org/service";

/** Better Auth API keys store permissions as `{ resource: [action, ...] }`. */
function toKeyPermissions(perms: readonly Permission[]): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const p of perms) {
		const [resource, action] = p.split(":") as [string, string];
		const list = out[resource] ?? [];
		list.push(action);
		out[resource] = list;
	}
	return out;
}

function requireSession(ctx: Pick<Context, "via">): void {
	if (ctx.via !== "session") {
		throw new AppError("FORBIDDEN", "API keys can only be managed from a signed-in session");
	}
}

const apiKeysRouter = router({
	list: orgProcedure("apiKey", "read").query(async ({ ctx }) => {
		requireSession(ctx);
		const res = await ctx.deps.auth.api.listApiKeys({ headers: ctx.headers });
		const keys = Array.isArray(res) ? res : res.apiKeys;
		return keys
			.filter((k) => keyOrgId(k.metadata) === ctx.org.orgId)
			.map((k) => ({
				id: k.id,
				name: k.name,
				prefix: k.prefix,
				start: k.start,
				enabled: k.enabled,
				permissions: [...(parseKeyPermissions(k.permissions) ?? [])].sort(),
				expiresAt: k.expiresAt ? iso(new Date(k.expiresAt)) : null,
				lastRequest: k.lastRequest ? iso(new Date(k.lastRequest)) : null,
				createdAt: iso(new Date(k.createdAt)),
			}));
	}),

	/** The key is returned once; Better Auth stores only a hash. Keys never exceed the creator's permissions. */
	create: orgProcedure("apiKey", "create")
		.input(
			z.object({
				name: z.string().trim().min(1).max(64),
				expiresInDays: z.number().int().min(1).max(365).default(90),
				permissions: z.array(z.string()).max(ALL_PERMISSIONS.length).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			requireSession(ctx);
			const wanted = (input.permissions ?? [...ctx.perms]) as string[];
			const invalid = wanted.filter((p) => !isPermission(p));
			if (invalid.length > 0)
				throw new AppError("BAD_REQUEST", `Unknown permissions: ${invalid.join(", ")}`);
			const perms = [...new Set(wanted)] as Permission[];
			if (perms.some((p) => !ctx.perms.has(p))) {
				throw new AppError("FORBIDDEN", "An API key cannot have permissions you do not hold");
			}
			// Server-side call (no headers): permissions and metadata are server-only properties, and
			// authorisation has already been decided above from the caller's own permissions.
			const created = await ctx.deps.auth.api.createApiKey({
				body: {
					userId: ctx.user.id,
					name: input.name,
					expiresIn: input.expiresInDays * 86_400,
					permissions: toKeyPermissions(perms),
					metadata: { organizationId: ctx.org.orgId },
				},
			});
			await audit.record(ctx, {
				action: "apiKey.create",
				resourceType: "apiKey",
				resourceId: created.id,
				resourceName: input.name,
				metadata: { permissions: perms, expiresInDays: input.expiresInDays },
			});
			return {
				id: created.id,
				name: input.name,
				key: created.key,
				prefix: created.prefix,
				start: created.start,
				expiresAt: created.expiresAt ? iso(new Date(created.expiresAt)) : null,
				permissions: perms,
			};
		}),

	delete: orgProcedure("apiKey", "delete")
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			requireSession(ctx);
			const res = await ctx.deps.auth.api.listApiKeys({ headers: ctx.headers });
			const keys = Array.isArray(res) ? res : res.apiKeys;
			const target = found(
				keys.find((k) => k.id === input.id && keyOrgId(k.metadata) === ctx.org.orgId),
				"API key",
			);
			await ctx.deps.auth.api.deleteApiKey({ body: { keyId: target.id }, headers: ctx.headers });
			await audit.record(ctx, {
				action: "apiKey.delete",
				resourceType: "apiKey",
				resourceId: target.id,
				resourceName: target.name ?? undefined,
			});
			return { ok: true as const };
		}),
});

export const meRouter = router({
	get: authedProcedure.query(async ({ ctx }) => {
		const row = found(
			(await ctx.deps.db.select().from(user).where(eq(user.id, ctx.user.id)).limit(1))[0],
			"User",
		);
		return {
			user: {
				id: row.id,
				name: row.name,
				email: row.email,
				twoFactorEnabled: row.twoFactorEnabled ?? false,
				createdAt: iso(row.createdAt),
			},
			auth: ctx.via,
			org: ctx.org
				? { id: ctx.org.orgId, slug: ctx.org.slug, name: ctx.org.name, role: ctx.org.role }
				: null,
			orgs: ctx.memberships.map((m) => ({ id: m.orgId, slug: m.slug, name: m.name, role: m.role })),
			/** Operator-only permissions (`platform:*`) are listed only for the operator organization, so the UI hides what the API would refuse. */
			permissions: visiblePermissions(ctx).sort(),
			/** Full resource/action matrix, so the UI can render permission pickers without hard-coding it. */
			resources: RESOURCES,
		};
	}),

	updateProfile: authedProcedure
		.input(z.object({ name: z.string().trim().min(1).max(100) }))
		.mutation(async ({ ctx, input }) => {
			await ctx.deps.db
				.update(user)
				.set({ name: input.name, updatedAt: new Date() })
				.where(eq(user.id, ctx.user.id));
			return { name: input.name };
		}),

	setActiveOrg: authedProcedure
		.input(z.object({ orgId: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			if (!ctx.session)
				throw new AppError("BAD_REQUEST", "Only browser sessions have an active organization");
			const target = found(
				ctx.memberships.find((m) => m.orgId === input.orgId),
				"Organization",
			);
			await ctx.deps.db
				.update(session)
				.set({ activeOrganizationId: target.orgId })
				.where(eq(session.id, ctx.session.id));
			return { id: target.orgId, slug: target.slug, name: target.name, role: target.role };
		}),

	/** Invitations addressed to the signed-in user's email, to be accepted with `org.acceptInvitation`. */
	pendingInvitations: authedProcedure.query(async ({ ctx }) => {
		const bound = await ssoBoundOrganizationId(ctx.deps.db, ctx.user.id);
		const rows = await ctx.deps.db
			.select({
				id: invitation.id,
				organizationName: organization.name,
				role: invitation.role,
				expiresAt: invitation.expiresAt,
			})
			.from(invitation)
			.innerJoin(organization, eq(organization.id, invitation.organizationId))
			.where(
				and(
					eq(invitation.email, ctx.user.email.toLowerCase()),
					eq(invitation.status, "pending"),
					gt(invitation.expiresAt, new Date()),
					// An account another organization's single sign-on created only ever sees that organization's invitations.
					bound === null ? undefined : eq(invitation.organizationId, bound),
				),
			)
			.limit(50);
		return rows.map((r) => ({
			invitationId: r.id,
			organizationName: r.organizationName,
			role: r.role ?? "viewer",
			expiresAt: iso(r.expiresAt),
		}));
	}),

	apiKeys: apiKeysRouter,
});
