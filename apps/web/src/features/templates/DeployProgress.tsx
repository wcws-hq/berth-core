import { ArrowUpRight, CheckCircle, LockKey, WarningCircle } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useSubscription } from "@trpc/tanstack-react-query";
import { useMemo } from "react";
import { Link } from "react-router";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { DeployTimeline } from "@/ui/deploy-timeline";
import { StatusDot } from "@/ui/status-dot";
import { ProgressText } from "@/ui/text-motion";
import {
	type PlannedService,
	progressLabel,
	progressTone,
	type QueuedState,
	rolloutHeadline,
	showsTimeline,
	summarizeRollout,
} from "./progress-model";

export interface DeployProgressProps {
	projectId: string;
	environmentId: string;
	services: readonly PlannedService[];
	queued: readonly QueuedState[];
	notes: readonly string[];
	secretNames: readonly string[];
	replayed: boolean;
	onClose: () => void;
	/** Deployments that existed before this rollout began (a redeploy): never counted as its progress. */
	ignore?: ReadonlySet<string>;
}

/**
 * Follows the deployments a template created. The list is the source of truth; the
 * `deployment.events` stream only says when to look again, so a dropped event costs at most one
 * polling interval.
 */
export function DeployProgress({
	projectId,
	environmentId,
	services,
	queued,
	notes,
	secretNames,
	replayed,
	onClose,
	ignore,
}: DeployProgressProps) {
	const trpc = useTRPC();
	const ids = useMemo(() => new Set(services.map((s) => s.id)), [services]);

	const list = useQuery(
		trpc.deployment.list.queryOptions(
			{ environmentId, limit: 200 },
			{
				refetchInterval: (q) => {
					const items = (q.state.data?.items ?? []).filter((d) => !ignore?.has(d.id));
					return summarizeRollout(services, queued, items).finished ? false : 4000;
				},
			},
		),
	);
	useSubscription(
		trpc.deployment.events.subscriptionOptions(
			{},
			{
				onData: (event) => {
					if (ids.has(event.serviceId)) void list.refetch();
				},
			},
		),
	);

	const summary = useMemo(
		() =>
			summarizeRollout(
				services,
				queued,
				(list.data?.items ?? []).filter((d) => !ignore?.has(d.id)),
			),
		[services, queued, list.data, ignore],
	);
	const serviceLink = (serviceId: string) => `/projects/${projectId}/services/${serviceId}`;

	return (
		<div className="flex flex-col gap-5">
			<div
				role="status"
				aria-live="polite"
				className="flex items-center gap-2.5 rounded-lg border border-line-strong px-3 py-2.5 text-[13px]"
			>
				{summary.finished ? (
					summary.failed === 0 ? (
						<CheckCircle aria-hidden weight="fill" className="size-4 text-success" />
					) : (
						<WarningCircle aria-hidden weight="fill" className="size-4 text-danger" />
					)
				) : (
					<StatusDot tone="accent" live />
				)}
				<span className="font-medium text-fg">
					{summary.finished ? (
						rolloutHeadline(summary)
					) : (
						<ProgressText text={rolloutHeadline(summary)} speed={3} />
					)}
				</span>
				{replayed ? (
					<span className="ml-auto text-xs text-muted">Already created by an earlier request</span>
				) : null}
			</div>

			<ol className="divide-y divide-line-faint rounded-lg border">
				{summary.services.map((s) => (
					<li key={s.serviceId} className="flex flex-col gap-2.5 px-3 py-3">
						<div className="flex items-center justify-between gap-3">
							<div className="flex min-w-0 items-center gap-2.5">
								<StatusDot
									tone={progressTone(s.state)}
									live={!s.finished && progressTone(s.state) === "accent"}
									label={progressLabel(s.state)}
								/>
								<span className="num truncate text-[13px] font-medium text-fg">{s.name}</span>
								<span className="shrink-0 text-xs text-muted">{progressLabel(s.state)}</span>
							</div>
							<Link
								to={serviceLink(s.serviceId)}
								className="inline-flex shrink-0 items-center gap-1 text-xs text-muted transition-colors hover:text-accent focus-ring rounded"
							>
								Open
								<ArrowUpRight aria-hidden className="size-3.5" />
							</Link>
						</div>
						{s.deploymentId && showsTimeline(s.state) ? (
							<DeployTimeline status={s.state} size="compact" orientation="horizontal" />
						) : s.state === "waiting" ? (
							<p className="text-xs text-faint">
								Starts once {s.dependsOn.join(", ")} {s.dependsOn.length === 1 ? "is" : "are"}{" "}
								healthy.
							</p>
						) : null}
						{s.error ? (
							<p className="max-h-24 overflow-y-auto rounded-md bg-danger-soft px-2.5 py-2 text-xs leading-relaxed break-words text-danger">
								{s.error}
							</p>
						) : null}
					</li>
				))}
			</ol>

			{secretNames.length > 0 ? (
				<p className="flex items-start gap-2 text-xs leading-relaxed text-muted">
					<LockKey aria-hidden className="mt-0.5 size-3.5 shrink-0 text-faint" />
					<span>
						{secretNames.length} generated {secretNames.length === 1 ? "secret" : "secrets"} (
						<span className="num">
							{secretNames.slice(0, 3).join(", ")}
							{secretNames.length > 3 ? ", ..." : ""}
						</span>
						) were stored encrypted. Reveal them from{" "}
						<Link to="/secrets" className="text-accent underline-offset-4 hover:underline">
							Secrets
						</Link>
						.
					</span>
				</p>
			) : null}
			{notes.length > 0 ? (
				<ul className="flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted marker:text-faint">
					{notes.map((n) => (
						<li key={n}>{n}</li>
					))}
				</ul>
			) : null}

			<div className="flex items-center justify-end gap-2">
				<Button variant="ghost" asChild>
					<Link to={`/projects/${projectId}`}>View project</Link>
				</Button>
				<Button variant="primary" onClick={onClose}>
					Done
				</Button>
			</div>
		</div>
	);
}
