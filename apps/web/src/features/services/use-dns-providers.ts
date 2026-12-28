import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { DnsProviderDto } from "@/features/dns-providers/dns-provider-model";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { useDrainPages } from "./hooks";

export interface DnsProviderOptions {
	items: readonly DnsProviderDto[];
	loading: boolean;
	/** False without dnsProvider:read or when the list failed; the picker then keeps the id as typed. */
	available: boolean;
}

/** Every DNS provider of the organization (names and kinds, never credentials), drained page by page. */
export function useDnsProviders(): DnsProviderOptions {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("dnsProvider:read");
	const query = useInfiniteQuery(
		trpc.dnsProvider.list.infiniteQueryOptions(
			{ limit: 200 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, enabled: allowed },
		),
	);
	useDrainPages(query);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return {
		items,
		loading: !can.loaded || (allowed && query.isPending),
		available: allowed && !query.isError,
	};
}
