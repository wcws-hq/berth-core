import { appendAudit, customRole, invitation, member, organization, session, user } from "@wcws/db";
import { AppError, newId } from "@wcws/shared";
import { and, count, desc, eq, gt, lte } from "drizzle-orm";
import { z } from "zod";
import { createPasswordUser } from "../../auth";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { signInAndForwardCookies } from "../../session";
import { audit, authedProcedure, orgProcedure, publicProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { PasswordSchema } from "../setup/router";
import {
	assertCanAssignRole,
	findPendingInvitation,
	INVITATION_TTL_MS,
	invitationRef,
	mayJoinOrganization,
	ownerCountExcluding,
	roleLabel,
	userByEmail,
} from "./service";

const RoleRef = z.string().min(1).max(64);
const invitationRate = { name: "invitation", max: 10, windowSec: 60 } as const;

export const orgRouter = router({
	get: orgProcedure("organization", "read").query(async ({ ctx }) => {
		const row = found(
			(
				await ctx.deps.db
					.select()
					.from(organization)
					.where(eq(organization.id, ctx.org.orgId))
					.limit(1)
			)[0],
			"Organization",
		);
		const members = (
			await ctx.deps.db.select({ n: count() }).from(member).where(eq(member.organizationId, row.id))
		)[0]?.n;
		return {
			id: row.id,
			name: row.name,
			slug: row.slug,
			logo: row.logo,
			createdAt: iso(row.createdAt),
			memberCount: members ?? 0,
			yourRole: ctx.org.role,
		};
	}),

	/** The slug is immutable: it is part of every container and namespace name. */
	update: orgProcedure("organization", "update")
		.input(
			z
				.object({
					name: z.string().trim().min(1).max(80).optional(),
					logo: z.url().max(512).nullable().optional(),
				})
				.refine((v) => v.name !== undefined || v.logo !== undefined, "nothing to update"),
		)
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				const [row] = await tx
					.update(organization)
					.set({
						...(input.name !== undefined ? { name: input.name } : {}),
						...(input.logo !== undefined ? { logo: input.logo } : {}),
					})
					.where(eq(organization.id, ctx.org.orgId))
					.returning();
				const updated = found(row, "Organization");
				await audit.record(
					ctx,
					{
						action: "settings.update",
						resourceType: "organization",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: { scope: "organization", changed: Object.keys(input) },
					},
					tx,
				);
				return { id: updated.id, name: updated.name, slug: updated.slug, logo: updated.logo };
			}),
		),

	members: orgProcedure("member", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select({
					id: member.id,
					userId: member.userId,
					role: member.role,
					roleName: customRole.name,
					createdAt: member.createdAt,
					name: user.name,
					email: user.email,
					twoFactorEnabled: user.twoFactorEnabled,
				})
				.from(member)
				.innerJoin(user, eq(user.id, member.userId))
				.leftJoin(customRole, eq(customRole.id, member.role))
				.where(
					and(
						eq(member.organizationId, ctx.org.orgId),
						keysetBefore(member.createdAt, member.id, input.cursor),
					),
				)
				.orderBy(desc(member.createdAt), desc(member.id))
				.limit(input.limit + 1);
			return toPage(
				rows.map((r) => ({
					id: r.id,
					userId: r.userId,
					name: r.name,
					email: r.email,
					role: r.role,
					roleLabel: r.roleName ?? r.role,
					twoFactorEnabled: r.twoFactorEnabled ?? false,
					createdAt: iso(r.createdAt),
					_cursor: encodeCursor(r.createdAt, r.id),
				})),
				input.limit,
				(r) => r._cursor,
			);
		}),

	invite: orgProcedure("member", "create")
		.input(
			z.object({
				email: z
					.email()
					.max(254)
					.transform((e) => e.toLowerCase()),
				role: RoleRef,
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				const assigned = await assertCanAssignRole(ctx, input.role);
				const existing = await userByEmail(ctx.deps.db, input.email);
				if (existing) {
					const already = (
						await tx
							.select({ id: member.id })
							.from(member)
							.where(and(eq(member.organizationId, ctx.org.orgId), eq(member.userId, existing.id)))
							.limit(1)
					)[0];
					if (already) throw new AppError("CONFLICT", "That person is already a member");
				}
				// A pending row that has expired no longer counts, and the unique index on pending invitations would otherwise
				// refuse a fresh invitation for the same address.
				await tx
					.update(invitation)
					.set({ status: "expired" })
					.where(
						and(
							eq(invitation.organizationId, ctx.org.orgId),
							eq(invitation.email, input.email),
							eq(invitation.status, "pending"),
							lte(invitation.expiresAt, new Date()),
						),
					);
				const pending = (
					await tx
						.select({ id: invitation.id })
						.from(invitation)
						.where(
							and(
								eq(invitation.organizationId, ctx.org.orgId),
								eq(invitation.email, input.email),
								eq(invitation.status, "pending"),
								gt(invitation.expiresAt, new Date()),
							),
						)
						.limit(1)
				)[0];
				if (pending)
					throw new AppError("CONFLICT", "A pending invitation for that email already exists");
				const id = newId("inv");
				const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
				await tx.insert(invitation).values({
					id,
					organizationId: ctx.org.orgId,
					email: input.email,
					role: assigned.role,
					expiresAt,
					inviterId: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "member.invite",
						resourceType: "invitation",
						resourceId: invitationRef(id),
						resourceName: input.email,
						metadata: { role: assigned.label },
					},
					tx,
				);
				// The id is the join secret: it is only ever returned here, to the inviter.
				return {
					ref: invitationRef(id),
					email: input.email,
					role: assigned.label,
					expiresAt: iso(expiresAt),
					inviteUrl: `${ctx.deps.config.baseUrl}/invite/${id}`,
				};
			}),
		),

	invitations: orgProcedure("member", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select({
					id: invitation.id,
					email: invitation.email,
					role: invitation.role,
					roleName: customRole.name,
					expiresAt: invitation.expiresAt,
					createdAt: invitation.createdAt,
				})
				.from(invitation)
				.leftJoin(customRole, eq(customRole.id, invitation.role))
				.where(
					and(
						eq(invitation.organizationId, ctx.org.orgId),
						eq(invitation.status, "pending"),
						gt(invitation.expiresAt, new Date()),
						keysetBefore(invitation.createdAt, invitation.id, input.cursor),
					),
				)
				.orderBy(desc(invitation.createdAt), desc(invitation.id))
				.limit(input.limit + 1);
			return toPage(
				rows.map((r) => ({
					ref: invitationRef(r.id),
					email: r.email,
					role: r.roleName ?? r.role ?? "viewer",
					expiresAt: iso(r.expiresAt),
					createdAt: iso(r.createdAt),
					_cursor: encodeCursor(r.createdAt, r.id),
				})),
				input.limit,
				(r) => r._cursor,
			);
		}),

	revokeInvitation: orgProcedure("member", "delete")
		.input(z.object({ ref: z.string().regex(/^[0-9a-f]{16}$/) }))
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				const pending = await tx
					.select({ id: invitation.id, email: invitation.email })
					.from(invitation)
					.where(
						and(eq(invitation.organizationId, ctx.org.orgId), eq(invitation.status, "pending")),
					);
				const target = found(
					pending.find((p) => invitationRef(p.id) === input.ref),
					"Invitation",
				);
				await tx.update(invitation).set({ status: "revoked" }).where(eq(invitation.id, target.id));
				await audit.record(
					ctx,
					{
						action: "member.remove",
						resourceType: "invitation",
						resourceId: input.ref,
						resourceName: target.email,
						metadata: { invitation: true },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	invitationPreview: publicProcedure
		.meta({ rateLimit: invitationRate })
		.input(z.object({ invitationId: z.string().min(8).max(64) }))
		.query(async ({ ctx, input }) => {
			const inv = await findPendingInvitation(ctx.deps.db, input.invitationId);
			const hasAccount = Boolean(await userByEmail(ctx.deps.db, inv.email));
			return {
				organizationName: inv.organizationName,
				email: inv.email,
				role: (await roleLabel(ctx.deps.db, inv.organizationId, inv.role ?? "viewer")) ?? "viewer",
				expiresAt: iso(inv.expiresAt),
				hasAccount,
			};
		}),

	/** Create an account from an invitation (the only way to get an account after setup). */
	registerWithInvitation: publicProcedure
		.meta({ rateLimit: invitationRate })
		.input(
			z.object({
				invitationId: z.string().min(8).max(64),
				name: z.string().trim().min(1).max(100),
				password: PasswordSchema,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const { db } = ctx.deps;
			const inv = await findPendingInvitation(db, input.invitationId);
			if (await userByEmail(db, inv.email)) {
				throw new AppError(
					"CONFLICT",
					"An account with this email exists. Sign in, then accept the invitation.",
				);
			}
			const role = inv.role ?? "viewer";
			if ((await roleLabel(db, inv.organizationId, role)) === null) {
				throw new AppError(
					"BAD_REQUEST",
					"The invited role no longer exists. Ask for a new invitation.",
				);
			}
			const created = await createPasswordUser(ctx.deps.auth, {
				name: input.name,
				email: inv.email,
				password: input.password,
			});
			try {
				await db.transaction(async (tx) => {
					const claimed = await tx
						.update(invitation)
						.set({ status: "accepted" })
						.where(and(eq(invitation.id, inv.id), eq(invitation.status, "pending")))
						.returning({ id: invitation.id });
					if (claimed.length === 0)
						throw new AppError("NOT_FOUND", "Invitation not found or expired");
					await tx.insert(member).values({
						id: newId("mem"),
						organizationId: inv.organizationId,
						userId: created.id,
						role,
					});
					await appendAudit(tx, {
						organizationId: inv.organizationId,
						actorType: "user",
						actorId: created.id,
						actorLabel: created.email,
						action: "member.invite",
						resourceType: "invitation",
						resourceId: invitationRef(inv.id),
						resourceName: created.email,
						metadata: { accepted: true, registered: true },
						ip: ctx.ip,
						userAgent: ctx.userAgent,
						requestId: ctx.requestId,
					});
				});
			} catch (err) {
				await db.delete(user).where(eq(user.id, created.id));
				throw err;
			}
			await signInAndForwardCookies(ctx, created.email, input.password);
			return { organizationId: inv.organizationId };
		}),

	acceptInvitation: authedProcedure
		.meta({ rateLimit: invitationRate })
		.input(z.object({ invitationId: z.string().min(8).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const { db } = ctx.deps;
			const inv = await findPendingInvitation(db, input.invitationId);
			// Same 404 as an unknown invitation so ids cannot be probed for their invited email.
			if (inv.email.toLowerCase() !== ctx.user.email.toLowerCase()) {
				throw new AppError("NOT_FOUND", "Invitation not found or expired");
			}
			if (!(await mayJoinOrganization(db, ctx.user.id, inv.organizationId))) {
				throw new AppError(
					"FORBIDDEN",
					"This account was created through another organization's single sign-on, so it can only join that organization. Ask to be invited with a different email address.",
				);
			}
			const role = inv.role ?? "viewer";
			if ((await roleLabel(db, inv.organizationId, role)) === null) {
				throw new AppError(
					"BAD_REQUEST",
					"The invited role no longer exists. Ask for a new invitation.",
				);
			}
			await db.transaction(async (tx) => {
				const claimed = await tx
					.update(invitation)
					.set({ status: "accepted" })
					.where(and(eq(invitation.id, inv.id), eq(invitation.status, "pending")))
					.returning({ id: invitation.id });
				if (claimed.length === 0)
					throw new AppError("NOT_FOUND", "Invitation not found or expired");
				await tx.insert(member).values({
					id: newId("mem"),
					organizationId: inv.organizationId,
					userId: ctx.user.id,
					role,
				});
				await appendAudit(tx, {
					organizationId: inv.organizationId,
					actorType: "user",
					actorId: ctx.user.id,
					actorLabel: ctx.user.email,
					action: "member.invite",
					resourceType: "invitation",
					resourceId: invitationRef(inv.id),
					resourceName: ctx.user.email,
					metadata: { accepted: true },
					ip: ctx.ip,
					userAgent: ctx.userAgent,
					requestId: ctx.requestId,
				});
			});
			return { organizationId: inv.organizationId };
		}),

	setRole: orgProcedure("member", "update")
		.input(z.object({ userId: z.string().min(1).max(64), role: RoleRef }))
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				const assigned = await assertCanAssignRole(ctx, input.role);
				const target = found(
					(
						await tx
							.select({ id: member.id, role: member.role, email: user.email })
							.from(member)
							.innerJoin(user, eq(user.id, member.userId))
							.where(and(eq(member.organizationId, ctx.org.orgId), eq(member.userId, input.userId)))
							.limit(1)
					)[0],
					"Member",
				);
				if (target.role === "owner" && ctx.org.role !== "owner") {
					throw new AppError("FORBIDDEN", "Only owners can change an owner's role");
				}
				if (
					target.role === "owner" &&
					assigned.role !== "owner" &&
					(await ownerCountExcluding(ctx.deps.db, ctx.org.orgId, input.userId)) === 0
				) {
					throw new AppError("CONFLICT", "An organization needs at least one owner");
				}
				await tx.update(member).set({ role: assigned.role }).where(eq(member.id, target.id));
				await audit.record(
					ctx,
					{
						action: "member.role_change",
						resourceType: "member",
						resourceId: input.userId,
						resourceName: target.email,
						metadata: { from: target.role, to: assigned.role },
					},
					tx,
				);
				return { userId: input.userId, role: assigned.role, roleLabel: assigned.label };
			}),
		),

	removeMember: orgProcedure("member", "delete")
		.input(z.object({ userId: z.string().min(1).max(64) }))
		.mutation(({ ctx, input }) =>
			ctx.deps.db.transaction(async (tx) => {
				const target = found(
					(
						await tx
							.select({ id: member.id, role: member.role, email: user.email })
							.from(member)
							.innerJoin(user, eq(user.id, member.userId))
							.where(and(eq(member.organizationId, ctx.org.orgId), eq(member.userId, input.userId)))
							.limit(1)
					)[0],
					"Member",
				);
				if (target.role === "owner") {
					if (ctx.org.role !== "owner")
						throw new AppError("FORBIDDEN", "Only owners can remove an owner");
					if ((await ownerCountExcluding(ctx.deps.db, ctx.org.orgId, input.userId)) === 0) {
						throw new AppError("CONFLICT", "An organization needs at least one owner");
					}
				}
				await tx.delete(member).where(eq(member.id, target.id));
				// Their sessions must not keep pointing at an organization they no longer belong to.
				await tx
					.update(session)
					.set({ activeOrganizationId: null })
					.where(
						and(eq(session.userId, input.userId), eq(session.activeOrganizationId, ctx.org.orgId)),
					);
				await audit.record(
					ctx,
					{
						action: "member.remove",
						resourceType: "member",
						resourceId: input.userId,
						resourceName: target.email,
						metadata: { role: target.role },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),
});
