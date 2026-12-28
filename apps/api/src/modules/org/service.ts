import { sha256Hex } from "@wcws/crypto";
import { customRole, type Database, invitation, member, organization, user } from "@wcws/db";
import { AppError, BUILTIN_ROLES } from "@wcws/shared";
import { and, count, eq, gt, ne } from "drizzle-orm";
import { resolvePermissions } from "../../access";
import type { OrgContext } from "../../trpc";

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Public, non-secret handle for an invitation. The invitation id itself is the join secret. */
export const invitationRef = (invitationId: string): string => sha256Hex(invitationId).slice(0, 16);

export type RoleInfo = { role: string; label: string };

export async function roleLabel(
	db: Database,
	organizationId: string,
	role: string,
): Promise<string | null> {
	if ((BUILTIN_ROLES as readonly string[]).includes(role)) return role;
	const row = (
		await db
			.select({ name: customRole.name })
			.from(customRole)
			.where(and(eq(customRole.id, role), eq(customRole.organizationId, organizationId)))
			.limit(1)
	)[0];
	return row?.name ?? null;
}

/**
 * A caller may only hand out roles whose permissions they hold themselves, and only owners create
 * owners. This prevents privilege escalation through invitations, role changes and custom roles.
 */
export async function assertCanAssignRole(ctx: OrgContext, role: string): Promise<RoleInfo> {
	const label = await roleLabel(ctx.deps.db, ctx.org.orgId, role);
	if (label === null) throw new AppError("NOT_FOUND", "Role not found");
	if (role === "owner" && ctx.org.role !== "owner") {
		throw new AppError("FORBIDDEN", "Only owners can assign the owner role");
	}
	const target = await resolvePermissions(ctx.deps.db, ctx.org.orgId, role);
	for (const p of target) {
		if (!ctx.perms.has(p)) {
			throw new AppError("FORBIDDEN", "You cannot grant permissions you do not hold");
		}
	}
	return { role, label };
}

export async function ownerCountExcluding(
	db: Database,
	organizationId: string,
	userId: string,
): Promise<number> {
	const row = (
		await db
			.select({ n: count() })
			.from(member)
			.where(
				and(
					eq(member.organizationId, organizationId),
					eq(member.role, "owner"),
					ne(member.userId, userId),
				),
			)
	)[0];
	return row?.n ?? 0;
}

export async function findPendingInvitation(db: Database, invitationId: string) {
	const row = (
		await db
			.select({
				id: invitation.id,
				organizationId: invitation.organizationId,
				email: invitation.email,
				role: invitation.role,
				expiresAt: invitation.expiresAt,
				organizationName: organization.name,
			})
			.from(invitation)
			.innerJoin(organization, eq(organization.id, invitation.organizationId))
			.where(
				and(
					eq(invitation.id, invitationId),
					eq(invitation.status, "pending"),
					gt(invitation.expiresAt, new Date()),
				),
			)
			.limit(1)
	)[0];
	if (!row) throw new AppError("NOT_FOUND", "Invitation not found or expired");
	return row;
}

export async function userByEmail(db: Database, email: string) {
	return (await db.select().from(user).where(eq(user.email, email.toLowerCase())).limit(1))[0];
}

/**
 * The organization whose single sign-on provider created this account (`user.sso_organization_id`), or null for an
 * account that did not come from single sign-on. Such an account rests on that organization's word that the email is
 * theirs, which says nothing about anyone else's invitation: it can only join that organization.
 */
export async function ssoBoundOrganizationId(db: Database, userId: string): Promise<string | null> {
	const row = (
		await db
			.select({ bound: user.ssoOrganizationId })
			.from(user)
			.where(eq(user.id, userId))
			.limit(1)
	)[0];
	return row?.bound ?? null;
}

/** Whether this person may join `organizationId` through an invitation; see `ssoBoundOrganizationId`. */
export async function mayJoinOrganization(
	db: Database,
	userId: string,
	organizationId: string,
): Promise<boolean> {
	const bound = await ssoBoundOrganizationId(db, userId);
	return bound === null || bound === organizationId;
}
