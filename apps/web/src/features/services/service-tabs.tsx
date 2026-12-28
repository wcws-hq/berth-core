import type { ReactNode } from "react";
import { VolumeBackups } from "@/features/backups/VolumeBackups";
import { RequestsTab } from "@/features/requests/RequestsTab";
import { DeploymentsTab } from "@/features/runtime/DeploymentsTab";
import { LogsTab } from "@/features/runtime/LogsTab";
import { MetricsTab } from "@/features/runtime/MetricsTab";
import { TerminalTab } from "@/features/runtime/TerminalTab";
import { SchedulesTab } from "@/features/schedules/SchedulesTab";
import { UptimeTab } from "@/features/uptime/UptimeTab";
import type { SectionKey } from "@/ui/section-map";
import type { ServiceTabContext } from "./service-context";
import { ConfigurationTab, DomainsTab, EnvironmentTab } from "./tabs/ConfigurationTab";
import { OverviewTab } from "./tabs/OverviewTab";
import { RevisionsTab } from "./tabs/RevisionsTab";

export interface ServiceTabDef {
	/** Used in the URL (`?tab=id`); label, icon and colour come from the section map. */
	id: SectionKey;
	render: (ctx: ServiceTabContext) => ReactNode;
}

/** The tabs of the service page, in display order. `render` receives the shared ServiceTabContext. */
export const SERVICE_TABS: readonly ServiceTabDef[] = [
	{ id: "overview", render: (ctx) => <OverviewTab ctx={ctx} /> },
	{ id: "configuration", render: (ctx) => <ConfigurationTab ctx={ctx} /> },
	{ id: "environment", render: (ctx) => <EnvironmentTab ctx={ctx} /> },
	{ id: "domains", render: (ctx) => <DomainsTab ctx={ctx} /> },
	{ id: "revisions", render: (ctx) => <RevisionsTab ctx={ctx} /> },
	{ id: "deployments", render: (ctx) => <DeploymentsTab ctx={ctx} /> },
	{ id: "logs", render: (ctx) => <LogsTab ctx={ctx} /> },
	{ id: "metrics", render: (ctx) => <MetricsTab ctx={ctx} /> },
	{ id: "requests", render: (ctx) => <RequestsTab ctx={ctx} /> },
	{ id: "uptime", render: (ctx) => <UptimeTab ctx={ctx} /> },
	{ id: "terminal", render: (ctx) => <TerminalTab ctx={ctx} /> },
	{ id: "schedules", render: (ctx) => <SchedulesTab ctx={ctx} /> },
	{ id: "backups", render: (ctx) => <VolumeBackups ctx={ctx} /> },
];

export function resolveTab(id: string | null): ServiceTabDef {
	return SERVICE_TABS.find((t) => t.id === id) ?? (SERVICE_TABS[0] as ServiceTabDef);
}
