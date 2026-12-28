import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useDrainPages } from "@/features/services/hooks";
import { useTRPC } from "@/lib/trpc";

/** Every secret name in an environment (metadata only), drained page by page. */
export function useEnvironmentSecrets(environmentId: string, enabled = true) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.secret.list.infiniteQueryOptions(
			{ environmentId, limit: 200 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				enabled: enabled && environmentId !== "",
			},
		),
	);
	useDrainPages(query);
	return { query, items: query.data?.pages.flatMap((p) => p.items) ?? [] };
}

export function useInvalidateSecrets() {
	const trpc = useTRPC();
	const client = useQueryClient();
	return () => client.invalidateQueries(trpc.secret.list.pathFilter());
}
