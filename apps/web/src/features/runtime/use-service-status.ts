import { useQuery } from "@tanstack/react-query";
import { useTRPC } from "@/lib/trpc";

/** Live state from `service.status`: polled, and refreshed at once by deployment events. */
export function useServiceStatus(serviceId: string, enabled = true) {
	const trpc = useTRPC();
	return useQuery({
		...trpc.service.status.queryOptions({ id: serviceId }),
		refetchInterval: 5000,
		enabled,
	});
}
