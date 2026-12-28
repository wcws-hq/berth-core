import { useQuery } from "@tanstack/react-query";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";

/** The slice of the organization policy that decides what a published port or an extra network may do. */
export interface PublishPolicy {
	allowPublishedPorts: boolean;
	allowPublishOnAllInterfaces: boolean;
	allowPrivilegedHostPorts: boolean;
	allowExtraNetworks: boolean;
}

/**
 * The organization's published-port policy, or null while it loads or when the user cannot read
 * settings. Unknown policy never disables a control; the preflight check still reports a refusal.
 */
export function usePublishPolicy(): PublishPolicy | null {
	const trpc = useTRPC();
	const can = useCan();
	const policy = useQuery(
		trpc.settings.get.queryOptions(undefined, { enabled: can("settings:read") }),
	);
	const data = policy.data;
	if (!data) return null;
	return {
		allowPublishedPorts: data.allowPublishedPorts,
		allowPublishOnAllInterfaces: data.allowPublishOnAllInterfaces,
		allowPrivilegedHostPorts: data.allowPrivilegedHostPorts,
		allowExtraNetworks: data.allowExtraNetworks,
	};
}
