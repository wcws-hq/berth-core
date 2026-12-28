import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PlannedService } from "@/features/templates/progress-model";
import { useTRPC, useTRPCClient } from "@/lib/trpc";
import type { StackDetail } from "./compose-model";
import {
	dependencyMap,
	plannedServices,
	type SourceUpdate,
	type StackRedeployResult,
} from "./stack-model";

export interface RedeployVars {
	source?: SourceUpdate;
	envText?: string;
	prune: boolean;
	deploy: boolean;
	/** Names each service waits for, when the caller already holds the plan (a previewed diff). */
	dependsOn?: ReadonlyMap<string, readonly string[]>;
}

/** What a finished redeploy leaves for the page: the API result and what the rollout view needs. */
export interface RedeployOutcome {
	result: StackRedeployResult;
	/** The stack as it is after the call (credential values masked). */
	stack: StackDetail;
	/** Services of this rollout, in dependency order. */
	services: PlannedService[];
	/** Deployments that existed before the call; they are not part of this rollout. */
	ignore: ReadonlySet<string>;
}

/**
 * `compose.redeploy` plus what the rollout view needs: the dependency plan (a dry-run diff, unless the
 * caller has one), the deployments that already existed, and the stack read again afterwards.
 */
export function useStackRedeploy(stackId: string) {
	const trpc = useTRPC();
	const client = useTRPCClient();
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (vars: RedeployVars): Promise<RedeployOutcome> => {
			const before = queryClient.getQueryData(trpc.compose.get.queryKey({ id: stackId }));
			const ignore = new Set(
				before?.services.flatMap((s) => (s.latestDeployment ? [s.latestDeployment.id] : [])) ?? [],
			);
			let dependsOn = vars.dependsOn;
			if (vars.deploy && !dependsOn) {
				try {
					dependsOn = dependencyMap((await client.compose.diff.mutate({ id: stackId })).services);
				} catch {
					// The plan only labels waiting services; the rollout itself does not need it.
					dependsOn = new Map();
				}
			}
			const result = await client.compose.redeploy.mutate({
				id: stackId,
				prune: vars.prune,
				deploy: vars.deploy,
				...(vars.source ? { source: vars.source } : {}),
				...(vars.envText !== undefined ? { envText: vars.envText } : {}),
			});
			const stack = await queryClient.fetchQuery({
				...trpc.compose.get.queryOptions({ id: stackId }),
				staleTime: 0,
			});
			return {
				result,
				stack,
				services: plannedServices(stack.services, result.deployments, dependsOn ?? new Map()),
				ignore,
			};
		},
		onSettled: () => {
			void queryClient.invalidateQueries(trpc.compose.pathFilter());
			void queryClient.invalidateQueries(trpc.service.pathFilter());
			void queryClient.invalidateQueries(trpc.deployment.pathFilter());
		},
	});
}
