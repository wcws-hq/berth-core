import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LoadMore } from "@/features/org/LoadMore";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import { RunOutputSheet } from "./RunOutputSheet";
import {
	hasRunningRun,
	RUN_POLL_MS,
	RUN_STATUS,
	type RunStatus,
	runDurationLabel,
	TRIGGER_LABEL,
} from "./schedule-model";

export interface RunsTableProps {
	/** Only the runs of one schedule. */
	scheduleId?: string;
	status?: RunStatus;
	/** Adds the schedule and service columns; leave off when the list is already one schedule's. */
	showSchedule?: boolean;
	emptyTitle?: string;
	emptyDescription?: string;
	limit?: number;
}

/** Run history, newest first. Polls while a run is in flight; a row opens the run's output. */
export function RunsTable({
	scheduleId,
	status,
	showSchedule = false,
	emptyTitle = "No runs yet",
	emptyDescription = "Every run, scheduled or started by hand, is listed here with its result and output.",
	limit = 25,
}: RunsTableProps) {
	const trpc = useTRPC();
	const [openId, setOpenId] = useState<string | null>(null);
	const query = useInfiniteQuery(
		trpc.schedule.runs.list.infiniteQueryOptions(
			{
				limit,
				...(scheduleId ? { scheduleId } : {}),
				...(status ? { status } : {}),
			},
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				refetchInterval: (q) =>
					hasRunningRun(q.state.data?.pages.flatMap((p) => p.items) ?? []) ? RUN_POLL_MS : false,
			},
		),
	);

	if (query.isPending) return <TableSkeleton rows={4} columns={showSchedule ? 6 : 5} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load runs"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	const runs = query.data.pages.flatMap((p) => p.items);
	if (runs.length === 0) {
		return (
			<EmptyState
				variant="inline"
				icon={ClockCounterClockwise}
				title={status ? `No ${RUN_STATUS[status].label.toLowerCase()} runs` : emptyTitle}
				description={status ? "Nothing matches this filter yet." : emptyDescription}
				className="py-10"
			/>
		);
	}

	return (
		<>
			<Table aria-label="Schedule runs">
				<TableHeader>
					<TableRow>
						<TableHead>Status</TableHead>
						{showSchedule ? <TableHead>Schedule</TableHead> : null}
						<TableHead className="max-sm:hidden">Trigger</TableHead>
						<TableHead>Started</TableHead>
						<TableHead numeric>Duration</TableHead>
						<TableHead numeric className="max-sm:hidden">
							Exit
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{runs.map((r) => {
						const s = RUN_STATUS[r.status];
						return (
							<TableRow
								key={r.id}
								interactive
								tabIndex={0}
								onClick={() => setOpenId(r.id)}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										setOpenId(r.id);
									}
								}}
							>
								<TableCell>
									<Badge tone={s.tone}>{s.label}</Badge>
									{r.error ? (
										<span className="mt-1 block max-w-[28rem] text-xs break-words text-danger">
											{r.error}
										</span>
									) : null}
								</TableCell>
								{showSchedule ? (
									<TableCell>
										<span className="block text-[13px] font-medium text-fg">
											{r.scheduleName ?? "Deleted schedule"}
										</span>
										<span className="block text-xs text-faint">
											{r.serviceName ?? "Deleted service"}
										</span>
									</TableCell>
								) : null}
								<TableCell className="text-muted max-sm:hidden">
									{TRIGGER_LABEL[r.trigger]}
								</TableCell>
								<TableCell mono className="text-muted" title={absoluteTime(r.startedAt)}>
									{relativeTime(r.startedAt)}
								</TableCell>
								<TableCell mono numeric className="text-muted">
									{runDurationLabel(r)}
								</TableCell>
								<TableCell mono numeric className="text-muted max-sm:hidden">
									{r.exitCode === null ? "-" : r.exitCode}
								</TableCell>
							</TableRow>
						);
					})}
				</TableBody>
			</Table>
			<LoadMore
				shown={runs.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			<RunOutputSheet runId={openId} onClose={() => setOpenId(null)} />
		</>
	);
}
