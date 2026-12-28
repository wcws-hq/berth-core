import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";
import type { CheckDto } from "./uptime-model";

/** Every check of the organization, for pickers. Pages of 200 are drained until the cursor runs out. */
export function useAllChecks(enabled = true): {
	checks: CheckDto[];
	loading: boolean;
	error: unknown;
} {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.uptime.check.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled },
		),
	);
	useDrainPages(query);
	const checks = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return { checks, loading: enabled && (query.isPending || query.hasNextPage), error: query.error };
}
