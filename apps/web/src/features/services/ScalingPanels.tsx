import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { relativeTime } from "./format";
import {
	ACTION_LABEL,
	ACTION_TONE,
	canWake,
	changeLine,
	replicasLine,
	TRIGGER_LABEL,
} from "./scaling-activity-model";

/** Overview: replicas now and wanted, an asleep badge and the Wake now button. Renders nothing for a service that does not scale. */
export function ScalingStatus({ serviceId, mayDeploy }: { serviceId: string; mayDeploy: boolean }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const view = useQuery({
		...trpc.autoscale.get.queryOptions({ serviceId }),
		refetchInterval: 10_000,
	});
	const wake = useMutation(
		trpc.autoscale.wake.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.autoscale.pathFilter());
				void queryClient.invalidateQueries(trpc.service.pathFilter());
				toast.success("Waking the service up");
			},
			onError: (e) =>
				toast.error("Could not wake the service", { description: apiError(e).message }),
		}),
	);
	if (view.isPending) return <Skeleton className="h-5 w-40" />;
	const v = view.data;
	if (!v?.scalable) return null;
	return (
		<span className="flex flex-wrap items-center gap-2" data-testid="scaling-status">
			<span className="num">{replicasLine(v)}</span>
			{v.state === "asleep" ? <Badge tone="neutral">asleep</Badge> : null}
			{v.mode === "auto" && v.minReplicas !== null ? (
				<span className="text-xs text-muted">
					between {v.minReplicas} and {v.maxReplicas}
				</span>
			) : null}
			{v.pendingDeploy ? <Badge tone="warn">deploy to apply changes</Badge> : null}
			{canWake(v, mayDeploy) ? (
				<Button
					size="sm"
					variant="outline"
					loading={wake.isPending}
					onClick={() => wake.mutate({ serviceId })}
				>
					Wake now
				</Button>
			) : null}
		</span>
	);
}

/** Metrics: the newest scaling decisions with the reason and the numbers behind each. */
export function ScalingActivity({ serviceId }: { serviceId: string }) {
	const trpc = useTRPC();
	const history = useQuery({
		...trpc.autoscale.history.queryOptions({ serviceId, limit: 20 }),
		refetchInterval: 30_000,
	});
	if (history.isPending) return <Skeleton className="h-20 w-full" />;
	const items = history.data?.items ?? [];
	if (items.length === 0) return null;
	return (
		<section className="flex flex-col gap-3" data-testid="scaling-activity">
			<h3 className="text-[13px] font-medium text-fg">Scaling activity</h3>
			<ul className="flex flex-col divide-y divide-line rounded-md border border-line">
				{items.map((d) => (
					<li key={d.id} className="flex flex-col gap-1 px-3 py-2.5 text-[13px]">
						<span className="flex flex-wrap items-center gap-2">
							<Badge tone={ACTION_TONE[d.action]}>{ACTION_LABEL[d.action]}</Badge>
							<span className="num">{changeLine(d)}</span>
							<span className="text-xs text-muted">
								{TRIGGER_LABEL[d.trigger]}, {relativeTime(d.at)}
							</span>
						</span>
						<span className="text-muted">{d.reason}</span>
					</li>
				))}
			</ul>
		</section>
	);
}
