import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { useTRPC } from "@/lib/trpc";
import { useDrainPages } from "./hooks";

/** Every environment of a project, oldest first (production, then staging, then previews). */
export function useEnvironmentsOfProject(projectId: string) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.environment.list.infiniteQueryOptions(
			{ projectId, limit: 200 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				enabled: projectId !== "",
			},
		),
	);
	useDrainPages(query);
	const items = useMemo(
		() =>
			[...(query.data?.pages.flatMap((p) => p.items) ?? [])].sort((a, b) =>
				a.createdAt.localeCompare(b.createdAt),
			),
		[query.data],
	);
	return {
		items,
		isPending: query.isPending && projectId !== "",
		isError: query.isError,
		error: query.error,
		refetch: query.refetch,
		isRefetching: query.isRefetching,
	};
}
