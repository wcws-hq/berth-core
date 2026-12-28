import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { CertificateDto } from "@/features/certificates/certificate-model";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { useDrainPages } from "./hooks";

export interface CertificateOptions {
	items: readonly CertificateDto[];
	loading: boolean;
	/** False without certificate:read or when the list failed; the picker then keeps the id as typed. */
	available: boolean;
}

/** Every uploaded certificate of the organization (metadata only, never the key), drained page by page. */
export function useCertificates(): CertificateOptions {
	const trpc = useTRPC();
	const can = useCan();
	const allowed = can("certificate:read");
	const query = useInfiniteQuery(
		trpc.certificate.list.infiniteQueryOptions(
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
