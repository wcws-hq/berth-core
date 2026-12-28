import { Archive, ArrowCounterClockwise, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { useCan } from "@/features/org/use-me";
import { formatBytes } from "@/features/runtime/metrics-model";
import { absoluteTime, relativeTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Checkbox } from "@/ui/checkbox";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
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
import { toast } from "@/ui/toast";
import { RUN_LABEL, RUN_TONE, runDuration } from "./backup-model";
import { RestoreDialog, type RestoreTarget } from "./RestoreDialog";
import { type BackupKind, subjectLabel } from "./volume-backup-model";

export interface RunsPanelProps {
	/** Limits the list to one service and hides the service name. */
	serviceId?: string;
	/** Limits the list to database or volume backups. */
	kind?: BackupKind;
	status?: "running" | "succeeded" | "failed";
	emptyHint?: string;
	/** Whether the service of `serviceId` is known to be stopped, which relaxes the volume restore guard. */
	serviceStopped?: boolean | null;
}

export function RunsPanel({ serviceId, kind, status, emptyHint, serviceStopped }: RunsPanelProps) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [restoring, setRestoring] = useState<RestoreTarget | null>(null);
	const [deleting, setDeleting] = useState<{ id: string; label: string } | null>(null);
	const [force, setForce] = useState(false);

	const query = useInfiniteQuery(
		trpc.backup.runs.list.infiniteQueryOptions(
			{
				limit: 25,
				...(serviceId ? { serviceId } : {}),
				...(kind ? { kind } : {}),
				...(status ? { status } : {}),
			},
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				// Events refresh this list; the interval only covers a stream that has dropped.
				refetchInterval: (q) =>
					q.state.data?.pages.some((p) =>
						p.items.some((r) => r.status === "running" || r.restoreStatus === "running"),
					)
						? 5000
						: false,
			},
		),
	);
	const remove = useMutation(trpc.backup.delete.mutationOptions());

	if (query.isPending) return <TableSkeleton rows={4} columns={6} />;
	if (query.isError) {
		return (
			<ErrorState
				title="Could not load backups"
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
				icon={Archive}
				tone="backups"
				title="No backups yet"
				description={
					emptyHint ??
					"Back up a database or a volume now, or set a schedule. Every run shows up here with its size and duration."
				}
			/>
		);
	}
	// A page of one database needs no source column; everything else says what was backed up.
	const showSource = !(serviceId && kind === "database");

	return (
		<>
			<Table aria-label="Backup runs">
				<TableHeader>
					<TableRow>
						<TableHead>Status</TableHead>
						{showSource ? <TableHead>{serviceId ? "Volume" : "Source"}</TableHead> : null}
						<TableHead>Destination</TableHead>
						<TableHead>Started</TableHead>
						<TableHead numeric>Size</TableHead>
						<TableHead numeric>Duration</TableHead>
						<TableHead className="w-20">
							<span className="sr-only">Actions</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{runs.map((r) => (
						<TableRow key={r.id}>
							<TableCell>
								<span className="inline-flex items-center gap-2">
									<StatusDot tone={RUN_TONE[r.status]} live={r.status === "running"} />
									<span className="text-[13px] text-fg">{RUN_LABEL[r.status]}</span>
									{r.trigger === "schedule" ? <Badge size="sm">scheduled</Badge> : null}
								</span>
								{r.error ? (
									<span className="mt-1 block max-w-[28rem] text-xs break-words text-danger">
										{r.error}
									</span>
								) : null}
								{r.restoreStatus === "failed" && r.restoreError ? (
									<span className="mt-1 block max-w-[28rem] text-xs break-words text-danger">
										Restore failed: {r.restoreError}
									</span>
								) : null}
							</TableCell>
							{showSource ? (
								<TableCell mono className="text-muted">
									{serviceId
										? (r.volumeName ?? "-")
										: subjectLabel({
												kind: r.kind,
												serviceName: r.serviceName,
												volumeName: r.volumeName,
											})}
									{!serviceId && r.kind === "volume" ? (
										<Badge size="sm" className="ml-2">
											volume
										</Badge>
									) : null}
								</TableCell>
							) : null}
							<TableCell className="text-muted">{r.targetName ?? "deleted"}</TableCell>
							<TableCell mono className="text-muted" title={absoluteTime(r.startedAt)}>
								{relativeTime(r.startedAt)}
							</TableCell>
							<TableCell mono numeric className="text-muted">
								{r.sizeBytes === null ? "-" : formatBytes(r.sizeBytes)}
							</TableCell>
							<TableCell mono numeric className="text-muted">
								{runDuration(r.startedAt, r.finishedAt) ??
									(r.status === "running" ? "running" : "-")}
							</TableCell>
							<TableCell>
								<div className="flex items-center justify-end gap-0.5">
									{can("backup:restore") &&
									r.status === "succeeded" &&
									r.targetId &&
									r.serviceName ? (
										<IconButton
											label={`Restore ${subjectLabel(r)} from this backup`}
											icon={<ArrowCounterClockwise />}
											size="sm"
											disabled={r.restoreStatus === "running"}
											onClick={() =>
												setRestoring({
													id: r.id,
													kind: r.kind,
													serviceName: r.serviceName ?? "",
													volumeName: r.volumeName,
													serviceStopped: serviceId ? (serviceStopped ?? null) : null,
													startedAt: r.startedAt,
													sizeBytes: r.sizeBytes,
												})
											}
										/>
									) : null}
									{can("backup:delete") && r.status !== "running" ? (
										<IconButton
											label="Delete this backup"
											icon={<Trash />}
											size="sm"
											onClick={() => setDeleting({ id: r.id, label: absoluteTime(r.startedAt) })}
										/>
									) : null}
								</div>
							</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
			<LoadMore
				shown={runs.length}
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
			/>
			<RestoreDialog run={restoring} onOpenChange={(o) => !o && setRestoring(null)} />
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => {
					if (!o) {
						setDeleting(null);
						setForce(false);
					}
				}}
				title="Delete this backup?"
				description={
					<>
						The backup from <span className="num text-fg">{deleting?.label}</span> and its stored
						file are removed. It can no longer be restored.
					</>
				}
				confirmLabel="Delete backup"
				onConfirm={async () => {
					if (!deleting) return;
					const result = await remove.mutateAsync({ runId: deleting.id, force });
					void queryClient.invalidateQueries(trpc.backup.runs.pathFilter());
					void queryClient.invalidateQueries(trpc.database.list.pathFilter());
					if (result.objectError) {
						toast.warn("Record deleted, stored file remains", { description: result.objectError });
					} else {
						toast.success("Backup deleted");
					}
				}}
			>
				<div className="flex items-start gap-2.5">
					<Checkbox
						id="force-backup-delete"
						checked={force}
						onCheckedChange={(v) => setForce(v === true)}
						className="mt-0.5"
					/>
					<label htmlFor="force-backup-delete" className="text-xs leading-relaxed text-muted">
						Delete the record even if the stored file cannot be reached. The file may stay at the
						destination.
					</label>
				</div>
			</ConfirmAction>
		</>
	);
}
