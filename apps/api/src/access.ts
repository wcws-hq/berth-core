import { customRole, type Database, member, organization } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { isPermission, type Permission, permissionsForBuiltinRole } from "@wcws/shared";
import { and, asc, eq } from "drizzle-orm";

const log = getLogger("access");

export type Membership = {
	orgId: string;
	slug: string;
	name: string;
	role: string;
	/** The organization that runs this instance; see `operator.ts`. */
	isOperator: boolean;
};

export async function membershipsOf(db: Database, userId: string): Promise<Membership[]> {
	return db
		.select({
			orgId: organization.id,
			slug: organization.slug,
			name: organization.name,
			role: member.role,
			isOperator: organization.isOperator,
		})
		.from(member)
		.innerJoin(organization, eq(organization.id, member.organizationId))
		.where(eq(member.userId, userId))
		.orderBy(asc(member.createdAt), asc(member.id));
}

/**
 * Permissions for a member's role in one organization: a built-in role, else a custom role of that
 * same organization. Unknown roles resolve to no permissions (fail closed).
 */
export async function resolvePermissions(
	db: Database,
	organizationId: string,
	role: string,
): Promise<ReadonlySet<Permission>> {
	const builtin = permissionsForBuiltinRole(role);
	if (builtin) return builtin;
	const row = (
		await db
			.select({ permissions: customRole.permissions })
			.from(customRole)
			.where(and(eq(customRole.id, role), eq(customRole.organizationId, organizationId)))
			.limit(1)
	)[0];
	if (!row) {
		log.warn({ organizationId, role }, "member has a role that does not exist; granting nothing");
		return new Set();
	}
	return new Set(row.permissions.filter(isPermission));
}
