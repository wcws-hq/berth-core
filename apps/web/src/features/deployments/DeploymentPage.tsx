import { ArrowSquareOut, ArrowUUpLeft, Prohibit } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { nodeLabel } from "@/features/services/nodes";
import { useNodeOptions } from "@/features/services/use-nodes";
import { apiError, useTRPC } from "@/lib/trpc";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import { DeployTimeline } from "@/ui/deploy-timeline";
import { formatStageDuration } from "@/ui/deploy-timeline-model";
import { ConfirmDialog } from "@/ui/dialog";
import { ErrorState } from "@/ui/error-state";
import { LogViewer } from "@/ui/log-viewer";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import { CanaryPanel } from "./CanaryPanel";
import { DeploymentStatus } from "./DeploymentStatus";
import {
	actorLabel,
	isActiveStatus,
	shortCommit,
	stageProfile,
	triggerLabel,
} from "./deployment-model";
import { RollbackDialog } from "./RollbackDialog";
import { useDeploymentEvents } from "./use-deployment-events";
import { useDeploymentTail } from "./use-deployment-tail";

function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const t = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(t);
	}, [active]);
	return now;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<dt className="eyebrow">{label}</dt>
			<dd className="mt-1 truncate text-[13px] text-fg">{children}</dd>
		</div>
	);
}

function DetailSkeleton() {
	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6" aria-busy="true">
			<Skeleton className="h-4 w-64" />
			<Skeleton className="h-9 w-72" />
			<Skeleton className="h-16 w-full" />
			<Skeleton className="h-96 w-full" />
		</div>
	);
}

function DeploymentView({ id }: { id: string }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const can = useCan();
	const nodes = useNodeOptions();
	const query = useQuery({ ...trpc.deployment.get.queryOptions({ id }), refetchInterval: 15_000 });
	const d = query.data;
	useDeploymentEvents({ ...(d ? { serviceId: d.serviceId } : {}), enabled: d !== undefined });
	const tail = useDeploymentTail(id);
	const cancel = useMutation(trpc.deployment.cancel.mutationOptions());
	const [confirmCancel, setConfirmCancel] = useState(false);
	const [rollbackOpen, setRollbackOpen] = useState(false);

	const active = d ? isActiveStatus(d.status) : false;
	const now = useNow(active);
	const profile = useMemo(
		() =>
			d
				? stageProfile(
						tail.lines,
						d.status,
						d.finishedAt ? Date.parse(d.finishedAt) : active ? now : null,
					)
				: null,
		[d, tail.lines, active, now],
	);

	if (query.isError) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<ErrorState
					title="Could not open this deployment"
					description="It may belong to another organization or no longer exist."
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isRefetching}
					actions={
						<Button asChild variant="outline">
							<Link to="/deployments">All deployments</Link>
						</Button>
					}
				/>
			</div>
		);
	}
	if (!d || !profile) return <DetailSkeleton />;

	const elapsed =
		d.durationMs ?? (d.startedAt && active ? Math.max(0, now - Date.parse(d.startedAt)) : null);
	const servicePath = `/projects/${d.projectId}/services/${d.serviceId}`;

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<div className="flex flex-col gap-4">
				<Breadcrumbs
					items={[
						{ label: "Deployments", to: "/deployments" },
						{ label: d.serviceName, to: servicePath },
						{ label: `Revision #${d.revision}` },
					]}
				/>
				<PageHeader
					title={`${d.serviceName}, revision ${d.revision}`}
					description={
						<span className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
							<DeploymentStatus status={d.status} />
							<span>
								{d.projectName} <span aria-hidden>/</span> {d.environmentName}
							</span>
							<time dateTime={d.queuedAt} title={absoluteTime(d.queuedAt)}>
								{relativeTime(d.queuedAt)}
							</time>
						</span>
					}
					actions={
						<>
							{active && can("deployment:cancel") ? (
								<Button
									variant="danger"
									leadingIcon={<Prohibit className="size-4" />}
									onClick={() => setConfirmCancel(true)}
								>
									Cancel deployment
								</Button>
							) : null}
							{can("deployment:rollback") ? (
								<Button
									variant="outline"
									leadingIcon={<ArrowUUpLeft className="size-4" />}
									onClick={() => setRollbackOpen(true)}
								>
									Roll back
								</Button>
							) : null}
							<Button
								asChild
								variant="outline"
								trailingIcon={<ArrowSquareOut className="size-4" />}
							>
								<Link to={servicePath}>Open service</Link>
							</Button>
						</>
					}
				/>
			</div>

			<section aria-label="Pipeline" className="rounded-lg border bg-surface-1 px-5 py-5">
				<DeployTimeline
					status={d.status}
					orientation="auto"
					skipped={profile.skipped}
					durationsMs={profile.durationsMs}
					{...(profile.failedAt ? { failedAt: profile.failedAt } : {})}
				/>
			</section>

			<CanaryPanel deploymentId={d.id} />
			{d.error ? (
				<div
					role="alert"
					className="rounded-lg border border-danger/30 bg-danger-soft/40 px-4 py-3"
				>
					<p className="eyebrow text-danger">Why it stopped</p>
					<p className="num mt-1 break-words text-[13px] text-fg">{d.error}</p>
				</div>
			) : null}

			<dl className="grid grid-cols-2 gap-x-6 gap-y-5 border-b pb-6 sm:grid-cols-3 lg:grid-cols-6">
				<Fact label="Triggered by">
					{triggerLabel(d.trigger)}
					<span className="block truncate text-xs text-muted">{actorLabel(d)}</span>
				</Fact>
				<Fact label="Duration">
					{elapsed === null ? (
						<span className="text-faint">Not started</span>
					) : (
						<span className="num">{formatStageDuration(elapsed)}</span>
					)}
				</Fact>
				<Fact label="Revision">
					<Link
						to={`${servicePath}?tab=revisions`}
						className="num rounded-xs underline-offset-4 hover:underline focus-ring"
					>
						#{d.revision}
					</Link>
					<span className="block truncate text-xs text-muted">View spec and changes</span>
				</Fact>
				<Fact label="Commit">
					{d.commitSha ? (
						<>
							<span className="num">{shortCommit(d.commitSha)}</span>
							{d.commitMessage ? (
								<span className="block truncate text-xs text-muted" title={d.commitMessage}>
									{d.commitMessage}
								</span>
							) : null}
						</>
					) : (
						<span className="text-faint">Not from Git</span>
					)}
				</Fact>
				<Fact label="Image">
					{d.image ? (
						<span className="num" title={d.image}>
							{d.image}
						</span>
					) : (
						<span className="text-faint">Not built yet</span>
					)}
				</Fact>
				<Fact label="Node">{d.nodeId ? nodeLabel(nodes, d.nodeId) : "Unassigned"}</Fact>
			</dl>

			<section aria-label="Deployment log" className="flex flex-col gap-3">
				<div className="flex items-center justify-between gap-3">
					<h2 className="text-[15px] font-medium tracking-tight text-fg">Log</h2>
					<span className="text-xs text-muted" aria-live="polite">
						{tail.done ? "Complete" : tail.error ? "Reconnecting" : active ? "Streaming live" : ""}
					</span>
				</div>
				<div className="overflow-hidden rounded-lg border">
					<LogViewer
						lines={tail.lines}
						loading={tail.connecting && tail.lines.length === 0}
						showTimestamps
						label="Deployment log"
						height={520}
						emptyLabel={
							active ? "Waiting for the first log line" : "This deployment wrote no log lines"
						}
					/>
				</div>
			</section>

			<ConfirmDialog
				open={confirmCancel}
				onOpenChange={setConfirmCancel}
				title={`Cancel this deployment of ${d.serviceName}?`}
				description="The pipeline stops at the next safe point. A step already running on a node may still complete there, and the previous revision keeps serving."
				confirmLabel="Cancel deployment"
				tone="danger"
				onConfirm={async () => {
					try {
						await cancel.mutateAsync({ id: d.id });
						void queryClient.invalidateQueries(trpc.deployment.pathFilter());
						toast.success("Cancelling deployment");
					} catch (e) {
						toast.error("Could not cancel", { description: apiError(e).message });
					}
				}}
			/>
			<RollbackDialog
				serviceId={d.serviceId}
				serviceName={d.serviceName}
				open={rollbackOpen}
				onOpenChange={setRollbackOpen}
				preselectRevisionId={d.revisionId}
				onStarted={(deploymentId) => void navigate(`/deployments/${deploymentId}`)}
			/>
		</div>
	);
}

export function DeploymentPage() {
	const { deploymentId = "" } = useParams();
	return (
		<RequirePermission permission="deployment:read">
			<DeploymentView key={deploymentId} id={deploymentId} />
		</RequirePermission>
	);
}
