import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";
import { FormAlert } from "@/features/org/shared-ui";
import { absoluteTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { CopyButton } from "@/ui/copy-button";
import { ErrorState } from "@/ui/error-state";
import { LogViewer } from "@/ui/log-viewer";
import { Sheet, SheetContent } from "@/ui/sheet";
import { Skeleton } from "@/ui/skeleton";
import {
	OUTPUT_LIMIT_LABEL,
	outputLines,
	RUN_POLL_MS,
	RUN_STATUS,
	type RunDetailDto,
	runDurationLabel,
	TRIGGER_LABEL,
} from "./schedule-model";

export interface RunOutputSheetProps {
	/** The run to show; null keeps the sheet closed. */
	runId: string | null;
	onClose: () => void;
}

/** One run's status and the tail of what its command printed. Follows a run that is still going. */
export function RunOutputSheet({ runId, onClose }: RunOutputSheetProps) {
	const trpc = useTRPC();
	const query = useQuery(
		trpc.schedule.runs.get.queryOptions(
			{ id: runId ?? "" },
			{
				enabled: runId !== null,
				refetchInterval: (q) => (q.state.data?.status === "running" ? RUN_POLL_MS : false),
			},
		),
	);
	const run = runId !== null ? query.data : undefined;

	return (
		<Sheet open={runId !== null} onOpenChange={(open) => !open && onClose()}>
			{runId !== null ? (
				<SheetContent
					width="w-[min(52rem,100vw)]"
					title={run?.scheduleName ? `Run of ${run.scheduleName}` : "Run output"}
					description={run ? `Started ${absoluteTime(run.startedAt)}` : "Loading the run"}
				>
					{query.isError ? (
						<div className="p-5">
							<ErrorState
								title="Could not load this run"
								error={query.error}
								onRetry={() => void query.refetch()}
								retrying={query.isFetching}
							/>
						</div>
					) : run ? (
						<RunBody run={run} />
					) : (
						<div className="flex flex-col gap-4 p-5" aria-busy="true">
							<Skeleton className="h-5 w-64" />
							<Skeleton className="h-72 w-full" />
						</div>
					)}
				</SheetContent>
			) : null}
		</Sheet>
	);
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<dt className="text-[11px] tracking-wide text-faint uppercase">{label}</dt>
			<dd className="num mt-0.5 truncate text-[13px] text-fg">{children}</dd>
		</div>
	);
}

function RunBody({ run }: { run: RunDetailDto }) {
	const lines = useMemo(() => outputLines(run.output), [run.output]);
	const status = RUN_STATUS[run.status];
	const empty =
		run.status === "running"
			? "Waiting for output"
			: run.status === "skipped"
				? "Nothing was run"
				: "This run printed nothing";

	return (
		<div className="flex h-full flex-col gap-4 p-5">
			<div className="flex flex-wrap items-center gap-2">
				<Badge tone={status.tone}>{status.label}</Badge>
				<Badge>{TRIGGER_LABEL[run.trigger]}</Badge>
				{run.serviceName ? (
					<span className="text-[13px] text-muted">on {run.serviceName}</span>
				) : null}
			</div>
			<dl className="grid grid-cols-3 gap-4">
				<Fact label="Duration">{runDurationLabel(run)}</Fact>
				<Fact label="Exit code">{run.exitCode === null ? "-" : run.exitCode}</Fact>
				<Fact label="Output">
					{lines.length === 0 ? "none" : `${lines.length} ${lines.length === 1 ? "line" : "lines"}`}
				</Fact>
			</dl>
			{run.error ? (
				<FormAlert tone={run.status === "skipped" ? "warn" : "danger"}>{run.error}</FormAlert>
			) : null}
			<div className="flex min-h-0 flex-1 flex-col gap-2">
				<div className="flex items-center justify-between gap-3">
					<h3 className="text-[13px] font-medium text-fg">Output</h3>
					{run.output === "" ? null : <CopyButton value={run.output} label="Copy output" />}
				</div>
				{run.outputTruncated ? (
					<p className="text-xs text-warn">
						This run printed more than it keeps. Only the last {OUTPUT_LIMIT_LABEL} is shown.
					</p>
				) : null}
				<div className="min-h-64 flex-1">
					<LogViewer lines={lines} showTimestamps={false} label="Run output" emptyLabel={empty} />
				</div>
			</div>
		</div>
	);
}
