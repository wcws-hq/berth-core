import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { useDrainPages } from "./hooks";

/**
 * Revisions and audit rows carry a user id. Names come from `org.members` when the caller may read
 * members; otherwise the id is all there is, and `memberLabel` shortens it.
 */
export function useMemberNames(): (userId: string | null) => string {
	const trpc = useTRPC();
	const can = useCan();
	const query = useInfiniteQuery(
		trpc.org.members.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: can("member:read") },
		),
	);
	useDrainPages(query);
	const names = useMemo(
		() => new Map((query.data?.pages.flatMap((p) => p.items) ?? []).map((m) => [m.userId, m.name])),
		[query.data],
	);
	return (userId) => {
		if (!userId) return "System";
		return names.get(userId) ?? `user ${userId.slice(-6)}`;
	};
}
