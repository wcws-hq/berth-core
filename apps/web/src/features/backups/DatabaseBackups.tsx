import { Archive, CloudArrowUp, Play } from "@phosphor-icons/react";
import { useState } from "react";
import { Link } from "react-router";
import { type EngineId, supportsBackups } from "@/features/databases/database-model";
import { useCan } from "@/features/org/use-me";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/empty-state";
import { BackupNowDialog } from "./BackupNowDialog";
import { RestoreBanner } from "./RestoreBanner";
import { RunsPanel } from "./RunsPanel";
import { SchedulesPanel } from "./SchedulesPanel";
import { useBackupEvents } from "./use-backup-events";
import { useDestinations } from "./use-backup-options";

/** The Backups tab of one database: run now, schedules, history and restore. */
export function DatabaseBackups({
	database,
}: {
	database: { id: string; name: string; engine: EngineId };
}) {
	const can = useCan();
	const destinations = useDestinations();
	const { restore } = useBackupEvents(database.id, "database");
	const [running, setRunning] = useState(false);

	if (!supportsBackups(database.engine)) {
		return (
			<EmptyState
				variant="inline"
				icon={Archive}
				title="Backups are not available for Redis"
				description="Redis keeps its data through its own persistence (RDB snapshots and the append-only file). The control plane can back up PostgreSQL, MySQL, MariaDB and MongoDB."
			/>
		);
	}

	return (
		<div className="flex flex-col gap-8">
			{!destinations.isPending && destinations.items.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={CloudArrowUp}
					title="Add a destination first"
					description="Backups need somewhere to go: a folder on the node or S3-compatible storage."
					actions={
						<Button asChild variant="primary">
							<Link to="/backups?tab=destinations">Add a destination</Link>
						</Button>
					}
				/>
			) : (
				<>
					<RestoreBanner restore={restore} />
					<section className="flex flex-col gap-3">
						<div className="flex items-center justify-between gap-3">
							<h3 className="text-[14px] font-medium tracking-tight text-fg">Schedules</h3>
						</div>
						<SchedulesPanel serviceId={database.id} kind="database" />
					</section>
					<section className="flex flex-col gap-3">
						<div className="flex items-center justify-between gap-3">
							<h3 className="text-[14px] font-medium tracking-tight text-fg">Backups</h3>
							{can("backup:run") ? (
								<Button
									size="sm"
									variant="outline"
									leadingIcon={<Play weight="fill" className="size-3.5" />}
									onClick={() => setRunning(true)}
								>
									Back up now
								</Button>
							) : null}
						</div>
						<RunsPanel serviceId={database.id} kind="database" />
					</section>
					{running ? (
						<BackupNowDialog
							open
							onOpenChange={setRunning}
							serviceId={database.id}
							kind="database"
						/>
					) : null}
				</>
			)}
		</div>
	);
}
