import { Navigate, Outlet, useMatches } from "react-router";
import { SectionHeader } from "@/ui/section-header";
import { type SectionKey, sectionMeta } from "@/ui/section-map";
import { SectionNav } from "@/ui/section-nav";
import { Skeleton } from "@/ui/skeleton";
import { useCan, useMe } from "../org/use-me";
import { defaultSettingsPath, visibleTabs } from "./settings-nav";

/** Tabs whose page has no header of its own, so the guide link sits in the Settings header. */
const HEADERLESS_TABS: ReadonlySet<SectionKey> = new Set([
	"organization",
	"members",
	"roles",
	"policy",
	"apiKeys",
	"branding",
	"account",
]);

export function SettingsIndex() {
	const me = useMe();
	const can = useCan();
	if (me.isPending) return <Skeleton className="h-40 w-full" />;
	return <Navigate to={defaultSettingsPath(can.permissions)} replace />;
}

export function SettingsLayout() {
	const can = useCan();
	const tabs = visibleTabs(can.permissions);
	const active = useMatches().at(-1)?.pathname;
	const current = tabs.find((t) => t.path === active);

	return (
		<div className="mx-auto w-full max-w-[1200px]">
			<SectionHeader
				id="settings"
				level={1}
				description={current ? sectionMeta(current.section).description : undefined}
				help={current && HEADERLESS_TABS.has(current.section) ? current.section : false}
			/>
			<div className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-x-12 gap-y-6 lg:grid-cols-[12rem_minmax(0,1fr)]">
				<SectionNav
					label="Settings sections"
					items={tabs.map((t) => ({ id: t.section, to: t.path }))}
					className="lg:sticky lg:top-[calc(var(--topbar-h)+2rem)] lg:self-start"
				/>
				<div className="min-w-0">
					<Outlet />
				</div>
			</div>
		</div>
	);
}
