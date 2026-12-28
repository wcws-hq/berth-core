import { Archive, CalendarPlus, CloudArrowUp, HardDrives, Play } from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { relativeTime } from "@/features/services/format";
import type { ServiceTabContext } from "@/features/services/service-context";
import { useTRPC } from "@/lib/trpc";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { StatusDot } from "@/ui/status-dot";
import { BackupNowDialog } from "./BackupNowDialog";
import { RUN_LABEL, RUN_TONE } from "./backup-model";
import { describeCron } from "./cron-model";
import { RestoreBanner } from "./RestoreBanner";
import { RunsPanel } from "./RunsPanel";
import { ScheduleDialog, type ScheduleRow } from "./ScheduleDialog";
import { SchedulesPanel } from "./SchedulesPanel";
import { useBackupEvents } from "./use-backup-events";
import { useDestinations } from "./use-backup-options";
import { latestRunByVolume, schedulesByVolume } from "./volume-backup-model";

/**
 * The Backups tab of a service: its volumes with their last backup and schedule, then every volume backup
 * with restore. Databases keep their own Backups tab on the database page.
 */
function VolumeBackupsBody({ ctx }: { ctx: ServiceTabContext }) {
	const { service, can } = ctx;
	const volumes = service.spec.volumes;
	const trpc = useTRPC();
	const destinations = useDestinations();
	const { restore } = useBackupEvents(service.id, "volume");
	const [backingUp, setBackingUp] = useState<string | null>(null);
	const [scheduling, setScheduling] = useState<{ volume: string; schedule?: ScheduleRow } | null>(
		null,
	);
	const stopped = service.desiredState === "stopped";

	const runs = useQuery({
		...trpc.backup.runs.list.queryOptions({ serviceId: service.id, kind: "volume", limit: 50 }),
		enabled: volumes.length > 0 && can("backup:read"),
	});
	const schedules = useInfiniteQuery({
		...trpc.backup.schedule.list.infiniteQueryOptions(
			{ serviceId: service.id, limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
		enabled: volumes.length > 0 && can("backup:read"),
	});

	if (!can("backup:read")) {
		return (
			<EmptyState
				variant="inline"
				icon={Archive}
				tone="backups"
				title="You cannot see backups"
				description="Ask an administrator for the backup:read permission."
			/>
		);
	}
	if (volumes.length === 0) {
		return (
			<EmptyState
				variant="inline"
				icon={HardDrives}
				tone="backups"
				title="This service has no volumes"
				description="Volume backups archive the files of a persistent volume. Add a volume in the configuration first."
				actions={
					<Button variant="outline" onClick={() => ctx.jumpToSection("volumes")}>
						Open the configuration
					</Button>
				}
			/>
		);
	}
	if (!destinations.isPending && destinations.items.length === 0) {
		return (
			<EmptyState
				variant="inline"
				icon={CloudArrowUp}
				tone="backups"
				title="Add a destination first"
				description="Backups need somewhere to go: a folder on the node or S3-compatible storage."
				actions={
					<Button asChild variant="primary">
						<Link to="/backups?tab=destinations">Add a destination</Link>
					</Button>
				}
			/>
		);
	}

	const latest = latestRunByVolume(runs.data?.items ?? []);
	const scheduled = schedulesByVolume(schedules.data?.pages.flatMap((p) => p.items) ?? []);
	const canRun = can("backup:run");
	const canEdit = can("backup:update");

	return (
		<div className="flex flex-col gap-10">
			<RestoreBanner restore={restore} />
			<section aria-label="Volumes" className="flex flex-col gap-3">
				<h3 className="text-[14px] font-medium tracking-tight text-fg">Volumes</h3>
				{runs.isError ? (
					<ErrorState
						title="Could not load backups"
						error={runs.error}
						onRetry={() => void runs.refetch()}
						retrying={runs.isFetching}
					/>
				) : (
					<ul className="flex flex-col divide-y rounded-lg border">
						{volumes.map((v) => {
							const last = latest.get(v.name);
							const own = scheduled.get(v.name) ?? [];
							const first = own[0];
							return (
								<li
									key={v.name}
									className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5"
								>
									<div className="min-w-0">
										<p className="num text-[13px] font-medium text-fg">{v.name}</p>
										<p className="num mt-0.5 text-xs text-faint">
											{v.mountPath}, {v.sizeGiB} GiB
										</p>
									</div>
									<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-8 gap-y-1 text-xs text-muted">
										<span className="inline-flex items-center gap-2">
											{runs.isPending ? (
												<Skeleton className="h-3.5 w-24" />
											) : last ? (
												<>
													<StatusDot
														tone={RUN_TONE[last.status]}
														live={last.status === "running"}
													/>
													<span className="text-fg">{RUN_LABEL[last.status]}</span>
													<span className="num text-faint">{relativeTime(last.startedAt)}</span>
												</>
											) : (
												<span className="text-faint">Never backed up</span>
											)}
										</span>
										<span>
											{first ? (
												<>
													<span className="text-fg">{describeCron(first.cron) ?? first.cron}</span>
													{first.enabled ? "" : " (paused)"}
													{own.length > 1 ? (
														<Badge size="sm" className="ml-2">
															+{own.length - 1}
														</Badge>
													) : null}
												</>
											) : (
												<span className="text-faint">No schedule</span>
											)}
										</span>
									</div>
									<div className="flex items-center gap-2">
										{canRun ? (
											<Button
												size="sm"
												variant="outline"
												leadingIcon={<Play weight="fill" className="size-3.5" />}
												onClick={() => setBackingUp(v.name)}
											>
												Back up now
											</Button>
										) : null}
										{canEdit ? (
											<Button
												size="sm"
												variant="outline"
												leadingIcon={<CalendarPlus className="size-3.5" />}
												onClick={() =>
													setScheduling({ volume: v.name, ...(first ? { schedule: first } : {}) })
												}
											>
												{first ? "Edit schedule" : "Schedule"}
											</Button>
										) : null}
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</section>
			<section aria-label="Schedules" className="flex flex-col gap-3">
				<h3 className="text-[14px] font-medium tracking-tight text-fg">Schedules</h3>
				<SchedulesPanel serviceId={service.id} kind="volume" />
			</section>
			<section aria-label="Backups" className="flex flex-col gap-3">
				<h3 className="text-[14px] font-medium tracking-tight text-fg">Backups</h3>
				<RunsPanel
					serviceId={service.id}
					kind="volume"
					serviceStopped={stopped}
					emptyHint="Back a volume up now or set a schedule. Every run shows up here with its size and duration, and can be restored."
				/>
			</section>
			{backingUp ? (
				<BackupNowDialog
					open
					onOpenChange={(o) => !o && setBackingUp(null)}
					serviceId={service.id}
					kind="volume"
					volumeName={backingUp}
				/>
			) : null}
			{scheduling ? (
				<ScheduleDialog
					open
					onOpenChange={(o) => !o && setScheduling(null)}
					serviceId={service.id}
					kind="volume"
					volumeName={scheduling.volume}
					{...(scheduling.schedule ? { schedule: scheduling.schedule } : {})}
				/>
			) : null}
		</div>
	);
}

export function VolumeBackups({ ctx }: { ctx: ServiceTabContext }) {
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader id="backups" />
			<VolumeBackupsBody ctx={ctx} />
		</div>
	);
}
