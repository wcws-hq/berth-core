import { useQuery } from "@tanstack/react-query";
import type { PublicBranding } from "@wcws/shared";
import { useTRPC } from "@/lib/trpc";
import { BUILT_IN_BRANDING } from "./branding-model";

/**
 * The public branding, available before anyone signs in. While it loads, and if it cannot be loaded, the built-in
 * look is used, so a slow or failing request never leaves the page without a name or an accent.
 */
export function useBranding(): PublicBranding {
	const trpc = useTRPC();
	const query = useQuery({
		...trpc.branding.get.queryOptions(),
		staleTime: 60_000,
		retry: 1,
	});
	return query.data ?? BUILT_IN_BRANDING;
}
