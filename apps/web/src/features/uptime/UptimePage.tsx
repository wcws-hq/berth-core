import { Plus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router";
import { RequirePermission } from "@/features/org/RequirePermission";
import { useCan } from "@/features/org/use-me";
import { useTRPC } from "@/lib/trpc";
import { Button } from "@/ui/button";
import { SectionHeader } from "@/ui/section-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/ui/tabs";
import { CheckDialog } from "./CheckDialog";
import { ChecksTable } from "./ChecksPanel";
import { IncidentsPanel } from "./IncidentsPanel";
import { MaintenancePanel } from "./MaintenancePanel";
import { StatusPagesPanel } from "./StatusPagesPanel";
import type { Tone, UptimeSummary } from "./uptime-model";

const TABS = [
	{ id: "checks", label: "Checks" },
	{ id: "incidents", label: "Incidents" },
	{ id: "maintenance", label: "Maintenance" },
	{ id: "pages", label: "Status pages" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const isTab = (v: string | null): v is TabId => TABS.some((t) => t.id === v);

const SUMMARY: readonly { key: keyof UptimeSummary; label: string; tone: Tone }[] = [
	{ key: "up", label: "Up", tone: "success" },
	{ key: "degraded", label: "Degraded", tone: "warn" },
	{ key: "down", label: "Down", tone: "danger" },
	{ key: "maintenance", label: "Maintenance", tone: "info" },
	{ key: "openIncidents", label: "Open incidents", tone: "danger" },
];

const TONE_TEXT: Record<Tone, string> = {
	success: "text-success",
	warn: "text-warn",
	danger: "text-danger",
	info: "text-info",
	neutral: "text-fg",
	accent: "text-accent",
};

function SummaryStrip() {
	const trpc = useTRPC();
	const query = useQuery({ ...trpc.uptime.summary.queryOptions(), refetchInterval: 30_000 });
	if (!query.data || query.data.total === 0) return null;
	const data = query.data;
	return (
		<dl className="grid grid-cols-2 gap-3 sm:grid-cols-5" aria-label="Summary">
			{SUMMARY.map((s) => (
				<div key={s.key} className="rounded-xl border bg-surface-1 px-4 py-3">
					<dt className="text-[11px] tracking-wide text-faint uppercase">{s.label}</dt>
					<dd
						className={`num mt-1 text-2xl font-medium ${data[s.key] > 0 ? TONE_TEXT[s.tone] : "text-muted"}`}
					>
						{data[s.key]}
					</dd>
				</div>
			))}
		</dl>
	);
}

function UptimeContent() {
	const can = useCan();
	const [params, setParams] = useSearchParams();
	const [creating, setCreating] = useState(false);
	const requested = params.get("tab");
	const tab: TabId = isTab(requested) ? requested : "checks";

	return (
		<div className="mx-auto w-full max-w-[1200px]">
			<SectionHeader
				id="uptime"
				level={1}
				actions={
					can("uptime:create") ? (
						<Button variant="tint" leadingIcon={<Plus />} onClick={() => setCreating(true)}>
							New check
						</Button>
					) : null
				}
			/>
			<div className="mt-6 flex flex-col gap-6">
				<SummaryStrip />
				<Tabs
					value={tab}
					onValueChange={(next) =>
						setParams(next === "checks" ? {} : { tab: next }, { replace: true })
					}
				>
					<TabsList aria-label="Uptime sections">
						{TABS.map((t) => (
							<TabsTrigger key={t.id} value={t.id}>
								{t.label}
							</TabsTrigger>
						))}
					</TabsList>
					<TabsContent value="checks" className="pt-5">
						<ChecksTable onAdd={() => setCreating(true)} />
					</TabsContent>
					<TabsContent value="incidents" className="pt-5">
						<IncidentsPanel />
					</TabsContent>
					<TabsContent value="maintenance" className="pt-5">
						<MaintenancePanel />
					</TabsContent>
					<TabsContent value="pages" className="pt-5">
						<StatusPagesPanel />
					</TabsContent>
				</Tabs>
			</div>
			{creating ? <CheckDialog open onOpenChange={setCreating} /> : null}
		</div>
	);
}

export function UptimePage() {
	return (
		<RequirePermission permission="uptime:read">
			<UptimeContent />
		</RequirePermission>
	);
}
