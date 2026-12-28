import { AppError, type Permission } from "@wcws/shared";
import type { Context } from "./context";

/**
 * The instance operator is the one organization that runs this installation: the organization first-run setup
 * creates (`organization.is_operator`). Some capabilities act on the whole instance, not on one tenant: the
 * whole-database backup, the updater, the platform facts and the platform log records that belong to no
 * organization. An organization permission cannot decide those, because the owner of any organization holds it.
 * They need both: the caller's active organization is the operator organization, and the caller holds the usual
 * permission there. On a single-organization instance the one organization is the operator, so nothing changes.
 */
export const OPERATOR_REFUSAL =
	"This is only available to the organization that runs this instance (the one created during setup).";

/** The permissions that exist only for the operator organization. */
export function isOperatorPermission(permission: Permission): boolean {
	return permission.startsWith("platform:");
}

/** True when the caller's active organization is the operator organization and the caller holds `permission` in it. */
export function holdsOperatorPermission(
	ctx: Pick<Context, "org" | "perms">,
	permission: Permission,
): boolean {
	return ctx.org?.isOperator === true && ctx.perms.has(permission);
}

/** Throws a clear refusal unless `holdsOperatorPermission`. */
export function requireOperatorPermission(
	ctx: Pick<Context, "org" | "perms">,
	permission: Permission,
): void {
	if (!holdsOperatorPermission(ctx, permission)) throw new AppError("FORBIDDEN", OPERATOR_REFUSAL);
}

/** The caller's permissions as the UI should see them: operator-only ones are left out outside the operator organization. */
export function visiblePermissions(ctx: Pick<Context, "org" | "perms">): Permission[] {
	return [...ctx.perms].filter((p) => ctx.org?.isOperator === true || !isOperatorPermission(p));
}
