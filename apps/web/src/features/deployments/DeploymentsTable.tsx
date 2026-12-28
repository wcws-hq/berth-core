import { GitCommit } from "@phosphor-icons/react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { Link } from "react-router";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { formatStageDuration } from "@/ui/deploy-timeline-model";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import { DeploymentStatus } from "./DeploymentStatus";
import { actorLabel, isActiveStatus, shortCommit, triggerLabel } from "./deployment-model";

export type DeploymentItem = inferRouterOutputs<AppRouter>["deployment"]["list"]["items"][number];

/** Where a deployment lives in the app. */
const deploymentPath = (id: string): string => `/deployments/${id}`;

function Duration({ item }: { item: DeploymentItem }) {
	if (item.durationMs !== null) return <>{formatStageDuration(item.durationMs)}</>;
	return <span className="text-faint">{isActiveStatus(item.status) ? "running" : "none"}</span>;
}

/** One row per deployment; the whole row opens the detail page through its first-cell link. */
export function DeploymentsTable({
	items,
	showService,
}: {
	items: readonly DeploymentItem[];
	showService: boolean;
}) {
	return (
		<Table aria-label="Deployments">
			<TableHeader>
				<TableRow>
					<TableHead>Status</TableHead>
					{showService ? <TableHead>Service</TableHead> : null}
					<TableHead numeric>Revision</TableHead>
					<TableHead>Source</TableHead>
					<TableHead>Trigger</TableHead>
					<TableHead>Started</TableHead>
					<TableHead numeric>Duration</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{items.map((d) => (
					<TableRow key={d.id} interactive className="group relative">
						<TableCell>
							<Link
								to={deploymentPath(d.id)}
								className="focus-ring rounded-xs after:absolute after:inset-0 after:content-['']"
								aria-label={`Open deployment of ${d.serviceName}, revision ${d.revision}`}
							>
								<DeploymentStatus status={d.status} />
							</Link>
						</TableCell>
						{showService ? (
							<TableCell>
								<div className="flex min-w-0 flex-col">
									<span className="truncate font-medium text-fg">{d.serviceName}</span>
									<span className="truncate text-xs text-faint">
										{d.projectName} <span aria-hidden>/</span> {d.environmentName}
									</span>
								</div>
							</TableCell>
						) : null}
						<TableCell numeric>#{d.revision}</TableCell>
						<TableCell>
							{d.commitSha ? (
								<div className="flex min-w-0 max-w-[22rem] flex-col">
									<span className="num inline-flex items-center gap-1 text-fg">
										<GitCommit aria-hidden className="size-3.5 text-faint" />
										{shortCommit(d.commitSha)}
									</span>
									{d.commitMessage ? (
										<span className="truncate text-xs text-muted">{d.commitMessage}</span>
									) : null}
								</div>
							) : d.image ? (
								<span className="num block max-w-[22rem] truncate text-muted" title={d.image}>
									{d.image}
								</span>
							) : (
								<span className="text-faint">Pending</span>
							)}
						</TableCell>
						<TableCell>
							<div className="flex flex-col">
								<span className="text-fg">{triggerLabel(d.trigger)}</span>
								<span className="text-xs text-muted">{actorLabel(d)}</span>
							</div>
						</TableCell>
						<TableCell>
							<time dateTime={d.queuedAt} title={absoluteTime(d.queuedAt)} className="text-muted">
								{relativeTime(d.queuedAt)}
							</time>
						</TableCell>
						<TableCell numeric>
							<Duration item={d} />
						</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}
