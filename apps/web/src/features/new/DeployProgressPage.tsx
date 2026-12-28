import { ArrowSquareOut, Check, SpinnerGap, WarningCircle, X } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { isActiveStatus, STATUS_META, stageProfile } from "@/features/deployments/deployment-model";
import { useDeploymentEvents } from "@/features/deployments/use-deployment-events";
import { useDeploymentTail } from "@/features/deployments/use-deployment-tail";
import { useCan } from "@/features/org/use-me";
import { DnsCheck } from "@/features/services/sections/ValidateDns";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { ErrorState } from "@/ui/error-state";
import { LogViewer } from "@/ui/log-viewer";
import { Skeleton } from "@/ui/skeleton";
import { toast } from "@/ui/toast";
import {
	explainFailure,
	type FailureAction,
	failedStep,
	isFailedStatus,
	type ProgressStep,
	progressSteps,
	siteUrl,
} from "./progress-model";

/** The four steps as a slim row: a mark, a name, and a rail between them. */
export function ProgressSteps({ steps }: { steps: readonly ProgressStep[] }) {
	return (
		<ol aria-label="Deployment progress" className="grid grid-cols-4 gap-2">
			{steps.map((s, i) => (
				<li
					key={s.key}
					aria-current={s.state === "current" ? "step" : undefined}
					className="flex min-w-0 flex-col items-center gap-2 text-center"
				>
					<div className="flex w-full items-center">
						<span
							aria-hidden
							className={cn(
								"h-0.5 flex-1 rounded-full transition-colors duration-300",
								i === 0 ? "bg-transparent" : s.state === "pending" ? "bg-line-strong" : "bg-accent",
							)}
						/>
						<span
							aria-hidden
							className={cn(
								"grid size-7 shrink-0 place-items-center rounded-full border transition-colors duration-300",
								s.state === "done" && "border-accent-line bg-accent-soft text-accent",
								s.state === "current" && "border-accent bg-accent-soft text-accent",
								s.state === "failed" && "border-danger/50 bg-danger-soft text-danger",
								s.state === "pending" && "border-line-strong text-faint",
							)}
						>
							{s.state === "done" ? (
								<Check className="size-3.5" weight="bold" />
							) : s.state === "failed" ? (
								<X className="size-3.5" weight="bold" />
							) : s.state === "current" ? (
								<SpinnerGap
									className="size-3.5 animate-spin motion-reduce:animate-none"
									weight="bold"
								/>
							) : null}
						</span>
						<span
							aria-hidden
							className={cn(
								"h-0.5 flex-1 rounded-full transition-colors duration-300",
								i === steps.length - 1
									? "bg-transparent"
									: steps[i + 1]?.state === "pending"
										? "bg-line-strong"
										: "bg-accent",
							)}
						/>
					</div>
					<span
						className={cn(
							"text-xs font-medium",
							s.state === "pending"
								? "text-faint"
								: s.state === "failed"
									? "text-danger"
									: "text-fg",
						)}
					>
						{s.label}
						<span className="sr-only">
							{s.state === "done"
								? ", done"
								: s.state === "current"
									? ", in progress"
									: s.state === "failed"
										? ", failed"
										: ", waiting"}
						</span>
					</span>
				</li>
			))}
		</ol>
	);
}

export function DeployProgressPage() {
	const { serviceId = "" } = useParams();
	const [params, setParams] = useSearchParams();
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const requested = params.get("deployment");
	const latest = useQuery(
		trpc.deployment.list.queryOptions({ serviceId, limit: 1 }, { enabled: requested === null }),
	);
	const start = useMutation(
		trpc.service.deploy.mutationOptions({
			onSuccess: (queued) => {
				void queryClient.invalidateQueries(trpc.deployment.pathFilter());
				setParams({ deployment: queued.deploymentId }, { replace: true });
			},
			onError: (e) =>
				toast.error("Could not start the deployment", { description: apiError(e).message }),
		}),
	);
	const deploymentId = requested ?? latest.data?.items[0]?.id ?? null;

	if (deploymentId === null) {
		if (latest.isPending) return <Skeleton className="mx-auto h-64 w-full max-w-3xl" />;
		return (
			<div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
				<PageHeader
					title="Not deployed yet"
					description="The app was created, but its first deployment did not start."
				/>
				<div>
					<Button
						variant="primary"
						loading={start.isPending}
						onClick={() => start.mutate({ id: serviceId })}
					>
						Deploy now
					</Button>
				</div>
			</div>
		);
	}
	return (
		<ProgressView
			key={deploymentId}
			deploymentId={deploymentId}
			serviceId={serviceId}
			retry={() => start.mutate({ id: serviceId })}
			retrying={start.isPending}
		/>
	);
}

const ACTION_LABEL: Record<FailureAction, string> = {
	retry: "Try again",
	"app-settings": "Change app settings",
	"full-log": "Open the full log",
	registries: "Open registries",
};

function ProgressView({
	deploymentId,
	serviceId,
	retry,
	retrying,
}: {
	deploymentId: string;
	serviceId: string;
	retry: () => void;
	retrying: boolean;
}) {
	const trpc = useTRPC();
	const can = useCan();
	const query = useQuery({
		...trpc.deployment.get.queryOptions({ id: deploymentId }),
		refetchInterval: (q) => (q.state.data && !isActiveStatus(q.state.data.status) ? false : 4000),
	});
	const service = useQuery(trpc.service.get.queryOptions({ id: serviceId }));
	const d = query.data;
	useDeploymentEvents({ ...(d ? { serviceId: d.serviceId } : {}), enabled: d !== undefined });
	const tail = useDeploymentTail(deploymentId);
	const spec = service.data?.spec;
	const status = d?.status ?? "queued";
	const active = d ? isActiveStatus(d.status) : true;
	const profile = useMemo(
		() =>
			d ? stageProfile(tail.lines, d.status, d.finishedAt ? Date.parse(d.finishedAt) : null) : null,
		[d, tail.lines],
	);
	const isImage = spec?.source.type === "image";
	const steps = progressSteps(status, {
		image: isImage,
		...(profile?.failedAt ? { failedAt: profile.failedAt } : {}),
	});

	if (query.isError) {
		return (
			<div className="mx-auto w-full max-w-3xl">
				<ErrorState
					title="Could not open this deployment"
					error={query.error}
					onRetry={() => void query.refetch()}
					retrying={query.isRefetching}
					actions={
						<Button asChild variant="outline">
							<Link to="/projects">All projects</Link>
						</Button>
					}
				/>
			</div>
		);
	}
	if (!d) return <Skeleton className="mx-auto h-64 w-full max-w-3xl" />;

	const live = d.status === "succeeded";
	const failed = isFailedStatus(d.status);
	const url = spec ? siteUrl(spec.domains) : null;
	const servicePath = `/projects/${d.projectId}/services/${serviceId}`;
	const help = failed
		? explainFailure({
				status: d.status,
				error: d.error,
				step: failedStep(d.status, profile?.failedAt),
				source: spec?.source.type ?? "git",
				port: spec?.ports[0]?.container ?? null,
			})
		: null;

	const title = live
		? "Your app is live"
		: failed
			? "The deployment did not finish"
			: `Deploying ${d.serviceName}`;
	const checkable = (spec?.domains ?? []).filter((x) => !x.host.endsWith(".sslip.io"));
	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-8">
			<PageHeader
				title={title}
				description={
					<>
						{d.serviceName} in {d.projectName} <span aria-hidden>/</span> {d.environmentName}
					</>
				}
			/>

			<ProgressSteps steps={steps} />
			<p role="status" aria-live="polite" className="text-[13px] text-muted">
				{live
					? "It started and answered its health check."
					: failed
						? STATUS_META[d.status].label
						: tail.error
							? "Reconnecting to the log..."
							: "Updating live. You can leave this page; the deployment keeps going."}
			</p>

			{live ? (
				<section
					aria-label="Your app is live"
					className="flex flex-col gap-5 rounded-xl border border-accent-line bg-accent-soft/40 p-5"
				>
					{url ? (
						<div className="flex flex-wrap items-center gap-3">
							<Button
								asChild
								variant="primary"
								size="lg"
								trailingIcon={<ArrowSquareOut className="size-4" />}
							>
								<a href={url} target="_blank" rel="noopener noreferrer">
									Open site
								</a>
							</Button>
							<span className="num min-w-0 truncate text-[13px] text-muted">{url}</span>
						</div>
					) : (
						<p className="text-[13px] text-muted">
							This app has no domain yet, so it is not reachable from the internet. Add one from the
							domain settings.
						</p>
					)}
					<nav aria-label="Next steps" className="flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
						<Link
							to={servicePath}
							className="text-fg underline-offset-4 hover:underline focus-ring"
						>
							Open the app page
						</Link>
						<Link
							to={`${servicePath}?tab=logs`}
							className="text-fg underline-offset-4 hover:underline focus-ring"
						>
							Logs
						</Link>
						<Link
							to={`${servicePath}?tab=domains`}
							className="text-fg underline-offset-4 hover:underline focus-ring"
						>
							Domain settings
						</Link>
					</nav>
					{checkable.length > 0 ? (
						<div className="flex flex-col gap-2 border-t border-accent-line/50 pt-4">
							<p className="text-xs text-muted">
								You use your own domain. Check that it points at this server:
							</p>
							{checkable.map((x) => (
								<div key={x.host} className="flex flex-wrap items-center gap-3">
									<span className="num text-[13px] text-fg">{x.host}</span>
									<DnsCheck host={x.host} serviceId={serviceId} srSuffix={` for ${x.host}`} />
								</div>
							))}
						</div>
					) : null}
				</section>
			) : null}

			{help ? (
				<section
					role="alert"
					aria-label="What went wrong"
					className="flex flex-col gap-3 rounded-xl border border-danger/30 bg-danger-soft/40 p-5"
				>
					<p className="flex items-center gap-2 text-[15px] font-medium text-fg">
						<WarningCircle aria-hidden className="size-5 shrink-0 text-danger" weight="fill" />
						{help.title}
					</p>
					<p className="max-w-[60ch] text-[13px] text-muted">{help.body}</p>
					<p className="max-w-[60ch] text-[13px] text-fg">{help.next}</p>
					<div className="flex flex-wrap gap-2 pt-1">
						{help.actions.map((action) =>
							action === "retry" ? (
								can("service:deploy") ? (
									<Button key={action} variant="primary" loading={retrying} onClick={retry}>
										{ACTION_LABEL[action]}
									</Button>
								) : null
							) : (
								<Button key={action} asChild variant="outline">
									<Link
										to={
											action === "app-settings"
												? `${servicePath}?tab=configuration`
												: action === "registries"
													? "/settings/registries"
													: `/deployments/${deploymentId}`
										}
									>
										{ACTION_LABEL[action]}
									</Link>
								</Button>
							),
						)}
					</div>
				</section>
			) : null}

			<section aria-label="Build log" className="flex flex-col gap-3">
				<div className="flex items-center justify-between gap-3">
					<h2 className="text-[15px] font-medium tracking-tight text-fg">
						{isImage ? "Log" : "Build log"}
					</h2>
					<span className="text-xs text-muted" aria-live="polite">
						{tail.done ? "Complete" : active ? "Streaming live" : ""}
					</span>
				</div>
				<div className="overflow-hidden rounded-lg border">
					<LogViewer
						lines={tail.lines}
						loading={tail.connecting && tail.lines.length === 0}
						showTimestamps
						label="Deployment log"
						height={360}
						emptyLabel={
							active ? "Waiting for the first log line" : "This deployment wrote no log lines"
						}
					/>
				</div>
			</section>
		</div>
	);
}
