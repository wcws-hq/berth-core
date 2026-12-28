import { useQuery } from "@tanstack/react-query";
import type { Permission } from "@wcws/shared";
import { useMemo } from "react";
import { useTRPC } from "@/lib/trpc";

/** The signed-in user, active organization, role and resolved permission set (`me.get`). */
export function useMe() {
	const trpc = useTRPC();
	return useQuery(trpc.me.get.queryOptions());
}

export interface CanChecker {
	/** True once `me` has loaded and the caller holds the permission. Never a security boundary. */
	(permission: Permission): boolean;
	loaded: boolean;
	permissions: ReadonlySet<Permission>;
}

/**
 * Permission-aware UI helper. It hides or disables controls the server would reject anyway;
 * the API remains the only authority.
 */
export function useCan(): CanChecker {
	const { data } = useMe();
	return useMemo(() => {
		const permissions = new Set((data?.permissions ?? []) as Permission[]);
		const check = ((permission: Permission) => permissions.has(permission)) as CanChecker;
		check.loaded = data !== undefined;
		check.permissions = permissions;
		return check;
	}, [data]);
}
