import { useInfiniteQuery } from "@tanstack/react-query";
import { expectedAddressOf } from "@wcws/shared";
import { useMemo } from "react";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { useDrainPages } from "./hooks";
import type { NodeOptionsState } from "./nodes";

/** Servers and clusters the editor can place a service on (`node.list`, drained). */
export function useNodeOptions(): NodeOptionsState {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("node:read");
	const query = useInfiniteQuery(
		trpc.node.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: allowed },
		),
	);
	useDrainPages(query);
	const options = useMemo(
		() =>
			(query.data?.pages.flatMap((p) => p.items) ?? []).map((n) => ({
				id: n.id,
				name: n.name,
				runtime: n.runtime,
				status: n.status,
				hostname: n.hostname,
				publicAddress: expectedAddressOf(n.info ?? {}),
			})),
		[query.data],
	);
	return {
		options,
		// permissions load asynchronously: do not flash the text fallback while `me` is in flight
		loading: !can.loaded || (allowed && query.isPending),
		error: query.error,
		available: allowed && !query.isError,
	};
}
