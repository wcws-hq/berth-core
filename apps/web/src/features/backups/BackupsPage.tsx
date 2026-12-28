import { Play } from "@phosphor-icons/react";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { Button } from "@/ui/button";
import { SectionHeader } from "@/ui/section-header";
import type { SectionKey } from "@/ui/section-map";
import { SectionTabList } from "@/ui/section-tabs";
import { Tabs, TabsContent } from "@/ui/tabs";
import { BackupNowDialog } from "./BackupNowDialog";
import { DestinationsPanel } from "./DestinationsPanel";
import { KeyPanel } from "./KeyPanel";
import { KindFilter } from "./KindFilter";
import { RestoreBanner } from "./RestoreBanner";
import { RunsPanel } from "./RunsPanel";
import { SchedulesPanel } from "./SchedulesPanel";
import { useBackupEvents } from "./use-backup-events";
import type { BackupKind } from "./volume-backup-model";

const TABS = [
	"backups",
	"schedules",
	"destinations",
	"encryptionKey",
] as const satisfies readonly SectionKey[];
type TabId = (typeof TABS)[number];

const isTab = (v: string | null): v is TabId => TABS.some((t) => t === v);

function BackupsContent() {
	const can = useCan();
	const [params, setParams] = useSearchParams();
	const [running, setRunning] = useState(false);
	const [kind, setKind] = useState<BackupKind | "all">("all");
	const { restore } = useBackupEvents();
	const requested = params.get("tab");
	const tab: TabId = isTab(requested) ? requested : "backups";

	return (
		<div className="mx-auto w-full max-w-[1200px]">
			<SectionHeader
				id="backups"
				level={1}
				description="Encrypted backups of databases and volumes: where they go, when they run and how to restore."
				actions={
					can("backup:run") ? (
						<Button
							variant="tint"
							leadingIcon={<Play weight="fill" className="size-3.5" />}
							onClick={() => setRunning(true)}
						>
							Back up now
						</Button>
					) : null
				}
			/>
			<div className="mt-6 flex flex-col gap-5">
				<RestoreBanner restore={restore} />
				<Tabs
					value={tab}
					onValueChange={(next) =>
						setParams(next === "backups" ? {} : { tab: next }, { replace: true })
					}
				>
					<SectionTabList label="Backup sections" items={TABS.map((id) => ({ id }))} />
					<TabsContent value="backups" className="flex flex-col gap-4 pt-5">
						<KindFilter value={kind} onChange={setKind} />
						<RunsPanel {...(kind === "all" ? {} : { kind })} />
					</TabsContent>
					<TabsContent value="schedules" className="flex flex-col gap-4 pt-5">
						<KindFilter value={kind} onChange={setKind} />
						<SchedulesPanel {...(kind === "all" ? {} : { kind })} />
					</TabsContent>
					<TabsContent value="destinations" className="pt-5">
						<DestinationsPanel />
					</TabsContent>
					<TabsContent value="encryptionKey" className="pt-5">
						<KeyPanel />
					</TabsContent>
				</Tabs>
			</div>
			{running ? <BackupNowDialog open onOpenChange={setRunning} /> : null}
		</div>
	);
}

export function BackupsPage() {
	return (
		<RequirePermission permission="backup:read">
			<BackupsContent />
		</RequirePermission>
	);
}
