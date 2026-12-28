import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTRPC } from "@/lib/trpc";
import { useDrainPages } from "./hooks";

/** The managed databases of one environment, the only services an app can link to (drained: there are few). */
export function useEnvironmentDatabases(environmentId: string) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.service.list.infiniteQueryOptions(
			{ environmentId, kind: "database", limit: 200 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				enabled: environmentId !== "",
			},
		),
	);
	useDrainPages(query);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return { items, isPending: query.isPending || query.hasNextPage, isError: query.isError };
}
