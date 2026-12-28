import { Timer } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { describeCron, formatUtc } from "@/features/backups/cron-model";
import { SectionHeader } from "@/features/integrations/SectionHeader";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Field } from "@/ui/field";
import { SectionHeader as PageSectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Switch } from "@/ui/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { toast } from "@/ui/toast";
import { RunsTable } from "./RunsTable";
import {
	lastRunSummary,
	RUN_POLL_MS,
	RUN_STATUS_FILTERS,
	type RunStatus,
	serviceSchedulesPath,
} from "./schedule-model";

const ANY = "any";

const STATUS_OPTIONS = [{ value: ANY, label: "All statuses" }, ...RUN_STATUS_FILTERS];

function SchedulesTable() {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const query = useInfiniteQuery(
		trpc.schedule.list.infiniteQueryOptions(
			{ limit: 50 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				refetchInterval: (q) =>
					q.state.data?.pages.some((p) => p.items.some((s) => s.lastRun?.status === "running"))
						? RUN_POLL_MS
						: false,
			},
		),
	);
	const toggle = useMutation(
		trpc.schedule.update.mutationOptions({
			onSuccess: () => void queryClient.invalidateQueries(trpc.schedule.pathFilter()),
			onError: (e) =>
				toast.error("Could not change the schedule", { description: apiError(e).message }),
		}),
	);
	const canUpdate = can("schedule:update");

	if (query.isPending) return <TableSkeleton rows={4} columns={6} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load schedules"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const items = query.data.pages.flatMap((p) => p.items);
	if (items.length === 0) {
		return (
			<EmptyState
				icon={Timer}
				tone="schedules"
				title="No schedules yet"
				description="A schedule runs a command inside a service's container on a timer, such as clearing a cache or sending a nightly digest. Open a service and use its Schedules tab to add one."
				actions={
					<Button asChild variant="tint">
						<Link to="/projects">Go to projects</Link>
					</Button>
				}
			/>
		);
	}

	return (
		<>
			<Table aria-label="Schedules">
				<TableHeader>
					<TableRow>
						<TableHead>Schedule</TableHead>
						<TableHead>Service</TableHead>
						<TableHead className="max-lg:hidden">When</TableHead>
						<TableHead>Last run</TableHead>
						<TableHead className="max-md:hidden">Next run</TableHead>
						<TableHead>Enabled</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{items.map((s) => {
						const last = lastRunSummary(s.lastRun);
						return (
							<TableRow key={s.id}>
								<TableCell className="font-medium">{s.name}</TableCell>
								<TableCell>
									{s.projectId && s.serviceName ? (
										<Link
											to={serviceSchedulesPath(s.projectId, s.serviceId)}
											className="rounded-xs text-[13px] font-medium text-fg hover:text-accent focus-ring"
										>
											{s.serviceName}
										</Link>
									) : (
										<span className="text-muted">Deleted service</span>
									)}
									{s.projectName ? (
										<span className="block text-xs text-faint">
											{s.projectName}
											{s.environmentName ? ` / ${s.environmentName}` : ""}
										</span>
									) : null}
								</TableCell>
								<TableCell className="max-lg:hidden">
									<span className="block text-[13px] text-fg">
										{describeCron(s.cron) ?? "Custom schedule"}
									</span>
									<span className="num text-xs text-faint">{s.cron}</span>
								</TableCell>
								<TableCell>
									{last.status === null ? (
										<span className="text-muted">{last.label}</span>
									) : (
										<>
											<Badge tone={last.tone} size="sm">
												{last.label}
											</Badge>
											<span className="block text-xs text-faint">{last.detail}</span>
										</>
									)}
								</TableCell>
								<TableCell mono className="whitespace-nowrap text-muted max-md:hidden">
									{s.enabled && s.nextRunAt ? formatUtc(s.nextRunAt) : "Paused"}
								</TableCell>
								<TableCell>
									<Switch
										aria-label={`${s.enabled ? "Pause" : "Resume"} ${s.name}`}
										checked={s.enabled}
										disabled={!canUpdate || (toggle.isPending && toggle.variables?.id === s.id)}
										onCheckedChange={(enabled) => toggle.mutate({ id: s.id, enabled })}
									/>
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<LoadMore
				shown={items.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
		</>
	);
}

function RecentRuns() {
	const [status, setStatus] = useState<RunStatus | typeof ANY>(ANY);
	return (
		<section>
			<SectionHeader
				title="Recent runs"
				description="Runs of every schedule, newest first. Select a run to read its output."
				actions={
					<Field label="Filter runs by status" hideLabel>
						<Select
							size="sm"
							className="w-40"
							options={STATUS_OPTIONS}
							value={status}
							onValueChange={(next) =>
								setStatus(RUN_STATUS_FILTERS.find((f) => f.value === next)?.value ?? ANY)
							}
						/>
					</Field>
				}
			/>
			<RunsTable
				showSchedule
				{...(status === ANY ? {} : { status })}
				emptyTitle="No runs yet"
				emptyDescription="Runs appear here as schedules fire or are started by hand."
			/>
		</section>
	);
}

function SchedulesContent() {
	return (
		<div className="mx-auto w-full max-w-[1200px]">
			<PageSectionHeader
				id="schedules"
				level={1}
				description="Commands that run inside a service's container on a timer, and how the last run went."
			/>
			<div className="mt-6 flex flex-col gap-10">
				<section>
					<SectionHeader
						title="All schedules"
						description="Times are UTC. Add or change a schedule from its service's Schedules tab."
					/>
					<SchedulesTable />
				</section>
				<RecentRuns />
			</div>
		</div>
	);
}

export function SchedulesPage() {
	return (
		<RequirePermission permission="schedule:read">
			<SchedulesContent />
		</RequirePermission>
	);
}
