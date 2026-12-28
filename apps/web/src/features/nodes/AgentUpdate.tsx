import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCan } from "@/features/org/use-me";
import { AGENT_STATE } from "@/features/settings/updates-model";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { toast } from "@/ui/toast";

/** The update state of one node's agent against the verified release; nothing is shown without platform:read. */
export function AgentUpdate({
	nodeId,
	withButton = false,
}: {
	nodeId: string;
	withButton?: boolean;
}) {
	const trpc = useTRPC();
	const can = useCan();
	const queryClient = useQueryClient();
	const agents = useQuery({
		...trpc.updates.agents.queryOptions(),
		enabled: can("platform:read"),
		staleTime: 15_000,
	});
	const update = useMutation(trpc.updates.updateAgent.mutationOptions());
	const row = agents.data?.nodes.find((n) => n.nodeId === nodeId);
	if (!row || row.state === "current") return null;
	const meta = AGENT_STATE[row.state] ?? { label: row.state, tone: "neutral" as const };
	return (
		<span className="inline-flex items-center gap-2" title={row.reason ?? undefined}>
			<Badge tone={meta.tone}>{meta.label}</Badge>
			{withButton &&
			(row.state === "available" || row.state === "failed") &&
			can("platform:update") ? (
				<Button
					size="sm"
					variant="outline"
					loading={update.isPending}
					onClick={() =>
						update.mutate(
							{ id: nodeId },
							{
								onSuccess: (r) => {
									toast.success(`Agent update to ${r.version} started`, {
										description: "The node restarts into the new version.",
									});
									void queryClient.invalidateQueries(trpc.updates.agents.pathFilter());
								},
								onError: (e) =>
									toast.error("Could not update the agent", { description: apiError(e).message }),
							},
						)
					}
				>
					Update agent
				</Button>
			) : null}
		</span>
	);
}
