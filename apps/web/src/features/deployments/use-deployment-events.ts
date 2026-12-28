import { useQueryClient } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import type { DeploymentStatus } from "@wcws/shared";
import { useTRPC } from "@/lib/trpc";

export interface DeploymentEvent {
	deploymentId: string;
	serviceId: string;
	status: DeploymentStatus;
	error: string | null;
	at: string;
}

/**
 * Status transitions of deployments (one service, or the whole organization) over SSE. Every event
 * also invalidates the deployment and service-status caches, so lists and headers stay current
 * without their own polling. Needs `deployment:read`.
 */
export function useDeploymentEvents(
	opts: { serviceId?: string; enabled?: boolean; onEvent?: (event: DeploymentEvent) => void } = {},
) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { serviceId, enabled = true, onEvent } = opts;
	return useSubscription(
		trpc.deployment.events.subscriptionOptions(serviceId ? { serviceId } : {}, {
			enabled,
			onData: (event) => {
				void queryClient.invalidateQueries(trpc.deployment.list.pathFilter());
				void queryClient.invalidateQueries(trpc.deployment.get.pathFilter());
				void queryClient.invalidateQueries(trpc.service.status.pathFilter());
				void queryClient.invalidateQueries(trpc.metrics.overview.pathFilter());
				onEvent?.(event);
			},
		}),
	);
}
