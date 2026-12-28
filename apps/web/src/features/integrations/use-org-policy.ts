import { useQuery } from "@tanstack/react-query";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";

/** Whether the org policy allows loopback registries; undefined while unknown or unreadable. */
export function useAllowLocalRegistries(): boolean | undefined {
	const trpc = useTRPC();
	const can = useCan();
	const policy = useQuery(
		trpc.settings.get.queryOptions(undefined, { enabled: can("settings:read") }),
	);
	return policy.data?.allowLocalRegistries;
}
