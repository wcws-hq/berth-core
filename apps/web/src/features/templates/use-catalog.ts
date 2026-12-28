import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";

/** The whole template catalog (it is vendored and static, so every page is fetched once and kept). */
export function useTemplateCatalog() {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.template.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, staleTime: 5 * 60_000 },
		),
	);
	useDrainPages(query);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return {
		items,
		isPending: query.isPending || query.hasNextPage,
		isError: query.isError,
		error: query.error,
		refetch: query.refetch,
		isFetching: query.isFetching,
	};
}
