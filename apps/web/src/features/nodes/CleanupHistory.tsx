import { ClockCounterClockwise } from "@phosphor-icons/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { runDuration } from "@/features/backups/backup-model";
import { LoadMore } from "@/features/org/LoadMore";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { StatusDot } from "@/ui/status-dot";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import {
	CLEANUP_STATUS,
	describeFreed,
	describeRunSummary,
	selectedTargetLabels,
} from "./cleanup-model";

/** Past cleanups of one server, newest first. Refreshes while one is running. */
export function CleanupHistory({ nodeId }: { nodeId: string }) {
	const trpc = useTRPC();
	const query = useInfiniteQuery(
		trpc.node.cleanupRuns.infiniteQueryOptions(
			{ id: nodeId, limit: 25 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				refetchInterval: (q) =>
					q.state.data?.pages.some((p) => p.items.some((r) => r.status === "running"))
						? 4000
						: false,
			},
		),
	);

	let body: React.ReactNode;
	if (query.isPending) body = <TableSkeleton rows={3} columns={6} />;
	else if (query.isError) {
		body = (
			<ErrorState
				title="Could not load the cleanup history"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	} else {
		const runs = query.data.pages.flatMap((p) => p.items);
		body =
			runs.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={ClockCounterClockwise}
					title="No cleanups yet"
					description="Manual and scheduled cleanups of this server are listed here with what they removed."
				/>
			) : (
				<>
					<Table aria-label="Cleanup history">
						<TableHeader>
							<TableRow>
								<TableHead>Status</TableHead>
								<TableHead>Removed</TableHead>
								<TableHead numeric>Freed</TableHead>
								<TableHead>Started</TableHead>
								<TableHead numeric>Duration</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{runs.map((r) => {
								const status = CLEANUP_STATUS[r.status];
								return (
									<TableRow key={r.id}>
										<TableCell className="align-top">
											<span className="inline-flex items-center gap-2">
												<StatusDot tone={status.tone} live={r.status === "running"} />
												<span className="text-[13px] text-fg">{status.label}</span>
												<Badge size="sm">{r.trigger === "schedule" ? "scheduled" : "manual"}</Badge>
											</span>
											{r.error ? (
												<span className="mt-1 block max-w-[28rem] break-words text-xs text-danger">
													{r.error}
												</span>
											) : null}
										</TableCell>
										<TableCell className="max-w-[24rem] align-top">
											<span className="text-[13px] text-fg">
												{describeRunSummary(r.summary) ||
													(r.status === "running" ? "In progress" : "-")}
											</span>
											<span className="mt-0.5 block text-xs text-faint">
												{selectedTargetLabels(r.targets).join(", ")}
											</span>
										</TableCell>
										<TableCell mono numeric className="align-top text-muted">
											{describeFreed(r.reclaimedBytes, r.summary)}
											{r.summary?.measuredNote ? (
												<span className="mt-1 block max-w-[18rem] text-right font-sans text-xs text-faint">
													Not measured: {r.summary.measuredNote}
												</span>
											) : null}
										</TableCell>
										<TableCell
											mono
											className="align-top text-muted"
											title={absoluteTime(r.startedAt)}
										>
											{relativeTime(r.startedAt)}
										</TableCell>
										<TableCell mono numeric className="align-top text-muted">
											{runDuration(r.startedAt, r.finishedAt) ??
												(r.status === "running" ? "running" : "-")}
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
				</>
			);
	}

	return (
		<section aria-label="Cleanup history" className="flex flex-col gap-3">
			<h3 className="text-[14px] font-medium tracking-tight text-fg">History</h3>
			{body}
		</section>
	);
}
