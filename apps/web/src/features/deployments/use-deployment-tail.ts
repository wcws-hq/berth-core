import { useSubscription } from "@trpc/tanstack-react-query";
import { useMemo, useState } from "react";
import { useTRPC } from "@/lib/trpc";
import type { LogLine } from "@/ui/log-viewer";
import { appendTail, type TailLine } from "./deployment-model";

/**
 * Live log lines of one deployment over `deployment.tail` (SSE). The stream replays every stored line
 * first and then follows new ones until the deployment is finished (`done`).
 */
export function useDeploymentTail(deploymentId: string) {
	const trpc = useTRPC();
	const [state, setState] = useState<{ id: string; lines: TailLine[]; done: boolean }>({
		id: deploymentId,
		lines: [],
		done: false,
	});
	// Switching deployments starts from scratch without an effect.
	const current = state.id === deploymentId ? state : { id: deploymentId, lines: [], done: false };

	const sub = useSubscription(
		trpc.deployment.tail.subscriptionOptions(
			{ deploymentId },
			{
				onData: (batch) =>
					setState((prev) => {
						const base =
							prev.id === deploymentId ? prev : { id: deploymentId, lines: [], done: false };
						return {
							id: deploymentId,
							lines: appendTail(base.lines, batch.lines),
							done: base.done || batch.done,
						};
					}),
			},
		),
	);

	const lines = useMemo<LogLine[]>(
		() => current.lines.map((l) => ({ id: l.id, ts: l.ts, stream: l.stream, text: l.line })),
		[current.lines],
	);
	return {
		lines,
		done: current.done,
		connecting: sub.status === "connecting",
		error: sub.error,
	};
}
