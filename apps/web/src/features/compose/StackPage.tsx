import { ArrowsClockwise, Cube, DotsThree, GitBranch, Rocket, Trash } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { PageHeader } from "@/app/PageHeader";
import { useCan } from "@/features/org/use-me";
import { relativeTime, type SourceSummary, sourceLabel } from "@/features/services/format";
import type { NodeOptionsState } from "@/features/services/nodes";
import { useEnvironmentsOfProject } from "@/features/services/use-environments";
import { useNodeOptions } from "@/features/services/use-nodes";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Breadcrumbs } from "@/ui/breadcrumbs";
import { Button } from "@/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { Panel, PanelBody, PanelHeader } from "@/ui/panel";
import { Skeleton } from "@/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { toast } from "@/ui/toast";
import { Tooltip } from "@/ui/tooltip";
import { deploymentLabel, deploymentTone, type StackDetail } from "./compose-model";
import { StackDeleteDialog } from "./StackDeleteDialog";
import { StackEnvPanel } from "./StackEnvPanel";
import { StackOutcomeDialog } from "./StackOutcomeDialog";
import { StackSourcePanel } from "./StackSourcePanel";
import {
	friendlyError,
	latestActivity,
	latestStatus,
	pollInterval,
	sourceSentence,
	stackAbilities,
	whyDisabled,
} from "./stack-model";
import { type RedeployOutcome, useStackRedeploy } from "./use-stack-redeploy";

function nodeName(nodes: NodeOptionsState, id: string | null): string {
	if (id === null) return "None";
	if (nodes.loading) return "...";
	return nodes.options.find((n) => n.id === id)?.name ?? "Unknown";
}

function ServicesTable({
	projectId,
	stack,
	nodes,
}: {
	projectId: string;
	stack: StackDetail;
	nodes: NodeOptionsState;
}) {
	if (stack.services.length === 0) {
		return (
			<EmptyState
				icon={Cube}
				title="No services in this stack"
				description="The stack has no services right now. Edit the source and apply it to create the services of the compose file."
			/>
		);
	}
	return (
		<Table aria-label="Services of this stack">
			<TableHeader>
				<TableRow>
					<TableHead>Service</TableHead>
					<TableHead>Origin</TableHead>
					<TableHead>Desired</TableHead>
					<TableHead>Latest deployment</TableHead>
					<TableHead>Node</TableHead>
					<TableHead>When</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{stack.services.map((s) => {
					const latest = s.latestDeployment;
					const when = latestActivity(latest);
					const source: SourceSummary = s.source;
					return (
						<TableRow key={s.id}>
							<TableCell>
								<Link
									to={`/projects/${projectId}/services/${s.id}`}
									className="num rounded-xs font-medium text-fg underline-offset-4 hover:text-accent hover:underline focus-ring"
								>
									{s.name}
								</Link>
							</TableCell>
							<TableCell className="max-w-72">
								<span className="num flex items-center gap-1.5 truncate text-xs text-muted">
									{s.source.type === "git" ? (
										<GitBranch aria-hidden className="size-3.5 shrink-0 text-faint" />
									) : null}
									<span className="truncate" title={sourceLabel(source)}>
										{sourceLabel(source)}
									</span>
								</span>
							</TableCell>
							<TableCell>
								<Badge tone={s.desiredState === "running" ? "neutral" : "warn"} size="sm">
									{s.desiredState === "running" ? "Running" : "Stopped"}
								</Badge>
							</TableCell>
							<TableCell>
								<span title={latest?.error ?? undefined}>
									<Badge tone={deploymentTone(latestStatus(latest))} size="sm">
										{deploymentLabel(latestStatus(latest))}
									</Badge>
								</span>
							</TableCell>
							<TableCell className="text-xs text-muted">{nodeName(nodes, s.nodeId)}</TableCell>
							<TableCell className="text-xs text-muted">
								{when ? relativeTime(when) : "Never"}
							</TableCell>
						</TableRow>
					);
				})}
			</TableBody>
		</Table>
	);
}

function PageSkeleton() {
	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6" aria-busy="true">
			<Skeleton className="h-4 w-64" />
			<Skeleton className="h-9 w-72" />
			<Skeleton className="h-48 w-full" />
			<Skeleton className="h-64 w-full" />
		</div>
	);
}

export function StackPage() {
	const { projectId = "", stackId = "" } = useParams();
	const trpc = useTRPC();
	const navigate = useNavigate();
	const can = useCan();
	const [outcome, setOutcome] = useState<RedeployOutcome | null>(null);
	const [deleting, setDeleting] = useState(false);
	const [deleted, setDeleted] = useState(false);

	const rolloutOpen = outcome !== null && outcome.result.deployments.length > 0;
	const stackQuery = useQuery(
		trpc.compose.get.queryOptions(
			{ id: stackId },
			{
				enabled: !deleted,
				refetchInterval: (q) => pollInterval(q.state.data?.services, rolloutOpen),
			},
		),
	);
	const project = useQuery(trpc.project.get.queryOptions({ id: projectId }));
	const environments = useEnvironmentsOfProject(projectId);
	const nodes = useNodeOptions();
	const redeploy = useStackRedeploy(stackId);

	if (stackQuery.isPending || project.isPending || environments.isPending) return <PageSkeleton />;

	const environment = environments.items.find((e) => e.id === stackQuery.data?.environmentId);
	if (stackQuery.isError || project.isError || !stackQuery.data || !environment) {
		const error = stackQuery.error ?? project.error;
		const notFound = !error || apiError(error).code === "NOT_FOUND";
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<ErrorState
					title={notFound ? "Could not open this stack" : "Could not load this stack"}
					description={
						notFound
							? "It may have been deleted, or it belongs to another project or organization."
							: undefined
					}
					error={error}
					onRetry={() => {
						void stackQuery.refetch();
						void project.refetch();
					}}
					retrying={stackQuery.isRefetching}
					actions={
						<Button asChild variant="outline">
							<Link to={`/projects/${projectId}`}>Back to the project</Link>
						</Button>
					}
				/>
			</div>
		);
	}

	const stack = stackQuery.data;
	const abilities = stackAbilities(can);
	const redeployReason = whyDisabled(abilities, "redeploy");
	const removeReason = whyDisabled(abilities, "remove");

	function redeployAll() {
		redeploy.mutate(
			{ prune: false, deploy: true },
			{
				onSuccess: setOutcome,
				onError: (e) =>
					toast.error("Could not redeploy", { description: friendlyError(apiError(e), "apply") }),
			},
		);
	}

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-6">
			<div className="flex flex-col gap-4">
				<Breadcrumbs
					items={[
						{ label: "Projects", to: "/projects" },
						{ label: project.data.name, to: `/projects/${projectId}` },
						{ label: stack.name },
					]}
				/>
				<PageHeader
					title={stack.name}
					eyebrow={stack.slug}
					description={sourceSentence(stack)}
					actions={
						<>
							<Tooltip content={redeployReason ?? ""} disabled={redeployReason === null}>
								<span>
									<Button
										variant="primary"
										disabled={redeployReason !== null}
										loading={redeploy.isPending}
										loadingLabel="Redeploying"
										leadingIcon={<Rocket className="size-4" />}
										onClick={redeployAll}
									>
										Redeploy all
									</Button>
								</span>
							</Tooltip>
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<IconButton
										label="Stack actions"
										variant="outline"
										icon={<DotsThree weight="bold" />}
									/>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end">
									<DropdownMenuItem
										tone="danger"
										icon={<Trash />}
										disabled={removeReason !== null}
										onSelect={() => setDeleting(true)}
									>
										Delete stack
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						</>
					}
				/>
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
					<Badge tone="accent" size="sm">
						{environment.name}
					</Badge>
					<span>
						{stack.services.length} {stack.services.length === 1 ? "service" : "services"}
					</span>
					<span>Updated {relativeTime(stack.updatedAt)}</span>
					{stack.sourceKind === "git" ? (
						<span className="inline-flex items-center gap-1">
							<ArrowsClockwise aria-hidden className="size-3" />
							Read from git
						</span>
					) : null}
				</div>
			</div>

			<section aria-label="Services" className="flex flex-col gap-3">
				<h2 className="eyebrow">Services</h2>
				<ServicesTable projectId={projectId} stack={stack} nodes={nodes} />
			</section>

			<StackSourcePanel stack={stack} abilities={abilities} onRedeployed={setOutcome} />
			<StackEnvPanel stack={stack} abilities={abilities} onRedeployed={setOutcome} />

			<Panel className="border-danger/30">
				<PanelHeader
					title="Danger zone"
					description="Deleting a stack removes every service it created."
				/>
				<PanelBody className="flex flex-wrap items-center justify-between gap-4">
					<p className="max-w-[60ch] text-[13px] text-muted">
						All {stack.services.length} {stack.services.length === 1 ? "service" : "services"} of{" "}
						<span className="num text-fg">{stack.name}</span> are taken off their nodes and deleted,
						together with the secrets the stack created. Volume data is kept unless you choose to
						delete it.
					</p>
					<Tooltip content={removeReason ?? ""} disabled={removeReason === null}>
						<span>
							<Button
								variant="danger"
								disabled={removeReason !== null}
								leadingIcon={<Trash className="size-4" />}
								onClick={() => setDeleting(true)}
							>
								Delete stack
							</Button>
						</span>
					</Tooltip>
				</PanelBody>
			</Panel>

			<StackOutcomeDialog
				outcome={outcome}
				projectId={projectId}
				environmentId={stack.environmentId}
				stackName={stack.name}
				onClose={() => setOutcome(null)}
			/>
			<StackDeleteDialog
				stack={stack}
				open={deleting}
				onOpenChange={setDeleting}
				onDeleted={() => {
					setDeleted(true);
					navigate(`/projects/${projectId}`);
				}}
			/>
		</div>
	);
}
