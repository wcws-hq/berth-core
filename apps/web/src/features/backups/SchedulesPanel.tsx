import { CalendarCheck, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { useCan } from "@/features/org/use-me";
import { relativeTime } from "@/features/services/format";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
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
import { describeCron, formatUtc } from "./cron-model";
import { ScheduleDialog, type ScheduleRow } from "./ScheduleDialog";
import { type BackupKind, scheduleUpsertBody, subjectLabel } from "./volume-backup-model";

export function SchedulesPanel({
	serviceId,
	kind,
	volumeName,
}: {
	/** Limits the list to one service and hides the service name. */
	serviceId?: string;
	/** Limits the list to database or volume schedules. */
	kind?: BackupKind;
	/** Limits a list of volume schedules to one volume. */
	volumeName?: string;
}) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const can = useCan();
	const [dialog, setDialog] = useState<{ schedule?: ScheduleRow } | null>(null);
	const [deleting, setDeleting] = useState<{ id: string; label: string } | null>(null);

	const query = useInfiniteQuery(
		trpc.backup.schedule.list.infiniteQueryOptions(
			{ limit: 50, ...(serviceId ? { serviceId } : {}) },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
	);
	const upsert = useMutation(
		trpc.backup.schedule.upsert.mutationOptions({
			onSuccess: () => void queryClient.invalidateQueries(trpc.backup.schedule.pathFilter()),
			onError: (e) =>
				toast.error("Could not change the schedule", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(
		trpc.backup.schedule.delete.mutationOptions({
			onSuccess: () => {
				void queryClient.invalidateQueries(trpc.backup.schedule.pathFilter());
				toast.success("Schedule deleted");
			},
		}),
	);

	const canEdit = can("backup:update");
	const add = canEdit ? (
		<Button
			size="sm"
			variant="primary"
			leadingIcon={<Plus className="size-4" />}
			onClick={() => setDialog({})}
		>
			New schedule
		</Button>
	) : null;

	let body: React.ReactNode;
	if (query.isPending) body = <TableSkeleton rows={3} columns={6} />;
	else if (query.isError) {
		body = (
			<ErrorState
				title="Could not load schedules"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	} else {
		const items = query.data.pages
			.flatMap((p) => p.items)
			.filter((s) => (kind ? s.kind === kind : true))
			.filter((s) => (volumeName ? s.volumeName === volumeName : true));
		const showSource = !(serviceId && kind === "database");
		body =
			items.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={CalendarCheck}
					tone="schedules"
					title="No schedules yet"
					description="A schedule backs up automatically and prunes old backups by count and age."
					actions={add}
				/>
			) : (
				<>
					<Table aria-label="Backup schedules">
						<TableHeader>
							<TableRow>
								{showSource ? <TableHead>{serviceId ? "Volume" : "Source"}</TableHead> : null}
								<TableHead>Destination</TableHead>
								<TableHead>Schedule</TableHead>
								<TableHead>Retention</TableHead>
								<TableHead>Next run</TableHead>
								<TableHead>Enabled</TableHead>
								<TableHead className="w-20">
									<span className="sr-only">Actions</span>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{items.map((s) => (
								<TableRow key={s.id}>
									{showSource ? (
										<TableCell mono className="text-fg">
											{serviceId ? (s.volumeName ?? "-") : subjectLabel(s)}
											{!serviceId && s.kind === "volume" ? (
												<Badge size="sm" className="ml-2">
													volume
												</Badge>
											) : null}
										</TableCell>
									) : null}
									<TableCell className="text-muted">{s.targetName ?? "deleted"}</TableCell>
									<TableCell>
										<span className="block text-[13px] text-fg">
											{describeCron(s.cron) ?? "Custom schedule"}
										</span>
										<span className="num text-xs text-faint">{s.cron}</span>
									</TableCell>
									<TableCell mono className="text-muted">
										{s.retentionCount}
										{s.retentionDays === null ? "" : ` / ${s.retentionDays} d`}
									</TableCell>
									<TableCell mono className="text-muted">
										{s.enabled && s.nextRunAt ? formatUtc(s.nextRunAt) : "paused"}
										{s.lastRunAt ? (
											<span className="block text-xs text-faint">
												last {relativeTime(s.lastRunAt)}
											</span>
										) : null}
									</TableCell>
									<TableCell>
										<Switch
											aria-label={`${s.enabled ? "Pause" : "Resume"} schedule for ${subjectLabel(s)}`}
											checked={s.enabled}
											disabled={!canEdit || upsert.isPending}
											onCheckedChange={(enabled) =>
												upsert.mutate(scheduleUpsertBody(s, { enabled }))
											}
										/>
									</TableCell>
									<TableCell>
										<div className="flex items-center justify-end gap-0.5">
											{canEdit ? (
												<IconButton
													label="Edit schedule"
													icon={<PencilSimple />}
													size="sm"
													onClick={() => setDialog({ schedule: s })}
												/>
											) : null}
											{can("backup:delete") ? (
												<IconButton
													label="Delete schedule"
													icon={<Trash />}
													size="sm"
													onClick={() =>
														setDeleting({
															id: s.id,
															label: `${subjectLabel(s)} to ${s.targetName ?? "destination"}`,
														})
													}
												/>
											) : null}
										</div>
									</TableCell>
								</TableRow>
							))}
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

	return (
		<div className="flex flex-col gap-4">
			<div className="flex items-center justify-between gap-3">
				<p className="text-[13px] text-muted">Times are UTC.</p>
				{query.data?.pages.some((p) => p.items.length > 0) ? add : null}
			</div>
			{body}
			{dialog ? (
				<ScheduleDialog
					open
					onOpenChange={(o) => !o && setDialog(null)}
					{...(serviceId ? { serviceId } : {})}
					{...(kind ? { kind } : {})}
					{...(volumeName ? { volumeName } : {})}
					{...(dialog.schedule ? { schedule: dialog.schedule } : {})}
				/>
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title="Delete this schedule?"
				description={
					<>
						Automatic backups of <span className="num text-fg">{deleting?.label}</span> stop.
						Backups that already exist are kept.
					</>
				}
				confirmLabel="Delete schedule"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</div>
	);
}
