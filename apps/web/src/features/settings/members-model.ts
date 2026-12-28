import { BUILTIN_ROLES } from "@wcws/shared";

export interface RoleOption {
	value: string;
	label: string;
	hint?: string;
}

export interface CustomRoleRef {
	id: string;
	name: string;
}

const BUILTIN_HINT: Record<(typeof BUILTIN_ROLES)[number], string> = {
	owner: "Full access",
	admin: "Manage all",
	developer: "Build, deploy",
	viewer: "Read-only",
};

/**
 * Roles the actor may hand out in a picker. Only owners can assign `owner` (the API enforces the
 * same rule). `current` keeps a role visible that is not in the list, for example a custom role the
 * caller cannot list.
 */
export function roleOptions(
	custom: readonly CustomRoleRef[],
	actorRole: string | null | undefined,
	current?: { value: string; label: string },
): RoleOption[] {
	const builtin: RoleOption[] = BUILTIN_ROLES.filter(
		(r) => r !== "owner" || actorRole === "owner",
	).map((r) => ({ value: r, label: r, hint: BUILTIN_HINT[r] }));
	const options = [
		...builtin,
		...custom.map((c) => ({ value: c.id, label: c.name, hint: "Custom" })),
	];
	if (current && !options.some((o) => o.value === current.value)) options.push(current);
	return options;
}

export interface MemberRow {
	userId: string;
	role: string;
}

export interface MemberGuard {
	/** Role can be changed or the member removed from the UI. */
	locked: boolean;
	reason: string | null;
}

/**
 * Pre-checks that mirror the API's owner rules so the UI can explain instead of failing. The API
 * stays authoritative: `ownersKnown` is only the owners on the pages loaded so far.
 */
export function memberGuard(input: {
	target: MemberRow;
	members: readonly MemberRow[];
	hasMorePages: boolean;
	actorRole: string | null | undefined;
}): MemberGuard {
	const { target, members, hasMorePages, actorRole } = input;
	if (target.role !== "owner") return { locked: false, reason: null };
	if (actorRole !== "owner") {
		return { locked: true, reason: "Only owners can change or remove an owner." };
	}
	const owners = members.filter((m) => m.role === "owner").length;
	if (owners <= 1 && !hasMorePages) {
		return {
			locked: true,
			reason: "An organization needs at least one owner. Promote someone else first.",
		};
	}
	return { locked: false, reason: null };
}

/**
 * Whether a reset link can be created for this member from the Members page. Mirrors the API: never
 * for yourself (that is Account security), and an owner's link only from an owner.
 */
export function resetLinkGuard(input: {
	target: MemberRow;
	actorUserId: string | undefined;
	actorRole: string | null | undefined;
}): MemberGuard {
	const { target, actorUserId, actorRole } = input;
	if (target.userId === actorUserId) {
		return { locked: true, reason: "Change your own password under Account security." };
	}
	if (target.role === "owner" && actorRole !== "owner") {
		return { locked: true, reason: "Only owners can create a reset link for an owner." };
	}
	return { locked: false, reason: null };
}
