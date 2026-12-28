import { CaretDown, PencilSimple, Play, Plus, Timer, Trash } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { describeCron, formatUtc } from "@/features/backups/cron-model";
import { ConfirmAction } from "@/features/integrations/ConfirmAction";
import { LoadMore } from "@/features/org/LoadMore";
import { RequirePermission } from "@/features/org/RequirePermission";
import { FormAlert } from "@/features/org/shared-ui";
import type { ServiceTabContext } from "@/features/services/service-context";
import { cn } from "@/lib/cn";
import { apiError, useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/code-block";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { IconButton } from "@/ui/icon-button";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { Switch } from "@/ui/switch";
import { toast } from "@/ui/toast";
import { RunsTable } from "./RunsTable";
import { ScheduleDialog } from "./ScheduleDialog";
import {
	commandText,
	formatSeconds,
	lastRunSummary,
	RUN_POLL_MS,
	runNowOutcome,
	type ScheduleDto,
} from "./schedule-model";

export function SchedulesTab({ ctx }: { ctx: ServiceTabContext }) {
	return (
		<RequirePermission permission="schedule:read">
			<Content ctx={ctx} />
		</RequirePermission>
	);
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<dt className="text-[11px] tracking-wide text-faint uppercase">{label}</dt>
			<dd className="mt-0.5 text-[13px] text-fg">{children}</dd>
		</div>
	);
}

interface CardProps {
	schedule: ScheduleDto;
	open: boolean;
	onToggleOpen: () => void;
	canUpdate: boolean;
	canRun: boolean;
	canDelete: boolean;
	toggling: boolean;
	starting: boolean;
	onToggleEnabled: (enabled: boolean) => void;
	onRun: () => void;
	onEdit: () => void;
	onDelete: () => void;
}

function ScheduleCard({
	schedule: s,
	open,
	onToggleOpen,
	canUpdate,
	canRun,
	canDelete,
	toggling,
	starting,
	onToggleEnabled,
	onRun,
	onEdit,
	onDelete,
}: CardProps) {
	const last = lastRunSummary(s.lastRun);
	const historyId = `schedule-history-${s.id}`;
	return (
		<li className="rounded-lg border bg-surface-1">
			<div className="flex flex-col gap-4 p-4">
				<div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2">
							<h3 className="min-w-0 truncate text-[14px] font-medium tracking-tight text-fg">
								{s.name}
							</h3>
							{s.enabled ? null : <Badge size="sm">Paused</Badge>}
						</div>
						<p className="mt-1 text-[13px] text-fg">
							{describeCron(s.cron) ?? "Custom schedule"}
							<span className="num ml-2 text-xs text-faint">{s.cron}</span>
						</p>
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						<Switch
							aria-label={`${s.enabled ? "Pause" : "Resume"} ${s.name}`}
							checked={s.enabled}
							disabled={!canUpdate || toggling}
							onCheckedChange={onToggleEnabled}
						/>
						{canRun ? (
							<Button
								size="sm"
								variant="outline"
								leadingIcon={<Play weight="fill" className="size-3" />}
								loading={starting}
								loadingLabel="Starting"
								onClick={onRun}
							>
								Run now
							</Button>
						) : null}
						{canUpdate ? (
							<IconButton
								label={`Edit ${s.name}`}
								icon={<PencilSimple />}
								size="sm"
								onClick={onEdit}
							/>
						) : null}
						{canDelete ? (
							<IconButton
								label={`Delete ${s.name}`}
								icon={<Trash />}
								size="sm"
								onClick={onDelete}
							/>
						) : null}
					</div>
				</div>

				<CodeBlock code={commandText(s.command)} wrap maxHeight={112} />

				<dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
					<Fact label="Last run">
						<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
							{last.status === null ? (
								<span className="text-muted">{last.label}</span>
							) : (
								<>
									<Badge tone={last.tone} size="sm">
										{last.label}
									</Badge>
									<span className="text-xs text-muted">{last.detail}</span>
								</>
							)}
						</span>
					</Fact>
					<Fact label="Next run">
						<span className="num text-muted">
							{s.enabled && s.nextRunAt ? formatUtc(s.nextRunAt) : "Paused"}
						</span>
					</Fact>
					<Fact label="Timeout">
						<span className="num text-muted">{formatSeconds(s.timeoutSec)}</span>
					</Fact>
				</dl>
			</div>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={historyId}
				onClick={onToggleOpen}
				className="focus-ring flex w-full items-center justify-between gap-2 border-t px-4 py-2 text-left text-xs text-muted transition-colors hover:bg-white/[0.03] hover:text-fg"
			>
				Run history
				<CaretDown
					aria-hidden
					className={cn("size-3.5 transition-transform duration-200", open && "rotate-180")}
				/>
			</button>
			{open ? (
				<div id={historyId} className="border-t p-4">
					<RunsTable
						scheduleId={s.id}
						emptyDescription="Runs show up here with their result and output, whether the schedule or a person started them."
						limit={10}
					/>
				</div>
			) : null}
		</li>
	);
}

function Content({ ctx }: { ctx: ServiceTabContext }) {
	const trpc = useTRPC();
	const queryClient = useQueryClient();
	const { can, service } = ctx;
	const [dialog, setDialog] = useState<{ schedule?: ScheduleDto } | null>(null);
	const [deleting, setDeleting] = useState<ScheduleDto | null>(null);
	const [openId, setOpenId] = useState<string | null>(null);

	const query = useInfiniteQuery(
		trpc.schedule.list.infiniteQueryOptions(
			{ serviceId: service.id, limit: 50 },
			{
				getNextPageParam: (last) => last.nextCursor ?? undefined,
				// A run in flight changes the last-run column; follow it until it finishes.
				refetchInterval: (q) =>
					q.state.data?.pages.some((p) => p.items.some((s) => s.lastRun?.status === "running"))
						? RUN_POLL_MS
						: false,
			},
		),
	);
	const refresh = () => void queryClient.invalidateQueries(trpc.schedule.pathFilter());
	const toggle = useMutation(
		trpc.schedule.update.mutationOptions({
			onSuccess: (row) => {
				refresh();
				toast.success(row.enabled ? "Schedule resumed" : "Schedule paused", {
					description: row.name,
				});
			},
			onError: (e) =>
				toast.error("Could not change the schedule", { description: apiError(e).message }),
		}),
	);
	const run = useMutation(
		trpc.schedule.run.mutationOptions({
			onSuccess: (row) => {
				const outcome = runNowOutcome(row);
				if (outcome.kind === "skipped") {
					toast.info(outcome.title, { description: outcome.description });
				} else {
					toast.success(outcome.title);
				}
				refresh();
			},
			onError: (e) => toast.error("Could not start the run", { description: apiError(e).message }),
		}),
	);
	const remove = useMutation(
		trpc.schedule.delete.mutationOptions({
			onSuccess: () => {
				refresh();
				toast.success("Schedule deleted");
			},
		}),
	);

	const canCreate = can("schedule:create");
	const add = canCreate ? (
		<Button
			size="sm"
			variant="primary"
			leadingIcon={<Plus className="size-4" />}
			onClick={() => setDialog({})}
		>
			New schedule
		</Button>
	) : null;

	let body: ReactNode;
	if (query.isPending) {
		body = (
			<div className="flex flex-col gap-3" aria-busy="true">
				<Skeleton className="h-44 w-full" />
				<Skeleton className="h-44 w-full" />
			</div>
		);
	} else if (query.isError) {
		body = (
			<ErrorState
				title="Could not load schedules"
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	} else {
		const items = query.data.pages.flatMap((p) => p.items);
		body =
			items.length === 0 ? (
				<EmptyState
					icon={Timer}
					tone="schedules"
					title="No schedules yet"
					description="A schedule runs a command inside this service's container on a timer, such as clearing a cache, sending a digest or running a nightly job. Every run keeps its result and output."
					actions={add}
				/>
			) : (
				<>
					<ul className="flex flex-col gap-3">
						{items.map((s) => (
							<ScheduleCard
								key={s.id}
								schedule={s}
								open={openId === s.id}
								onToggleOpen={() => setOpenId(openId === s.id ? null : s.id)}
								canUpdate={can("schedule:update")}
								canRun={can("schedule:run")}
								canDelete={can("schedule:delete")}
								toggling={toggle.isPending && toggle.variables?.id === s.id}
								starting={run.isPending && run.variables?.id === s.id}
								onToggleEnabled={(enabled) => toggle.mutate({ id: s.id, enabled })}
								onRun={() => run.mutate({ id: s.id })}
								onEdit={() => setDialog({ schedule: s })}
								onDelete={() => setDeleting(s)}
							/>
						))}
					</ul>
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
			<SectionHeader
				id="schedules"
				actions={query.data?.pages.some((p) => p.items.length > 0) ? add : null}
			/>
			{service.desiredState === "stopped" ? (
				<FormAlert tone="warn">
					This service is stopped. Scheduled runs and Run now are skipped until it is started again.
				</FormAlert>
			) : null}
			{body}
			{dialog ? (
				<ScheduleDialog
					open
					onOpenChange={(o) => !o && setDialog(null)}
					serviceId={service.id}
					{...(dialog.schedule ? { schedule: dialog.schedule } : {})}
				/>
			) : null}
			<ConfirmAction
				open={deleting !== null}
				onOpenChange={(o) => !o && setDeleting(null)}
				title={`Delete ${deleting?.name ?? "schedule"}?`}
				description="It stops running and its run history is removed. This cannot be undone."
				confirmLabel="Delete schedule"
				onConfirm={async () => {
					if (deleting) await remove.mutateAsync({ id: deleting.id });
				}}
			/>
		</div>
	);
}
