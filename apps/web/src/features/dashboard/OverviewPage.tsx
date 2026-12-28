import {
	HardDrives,
	type Icon,
	Package,
	RocketLaunch,
	Stack,
	UserPlus,
} from "@phosphor-icons/react";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { actorLabel, STATUS_META, triggerLabel } from "@/features/deployments/deployment-model";
import { useDeploymentEvents } from "@/features/deployments/use-deployment-events";
import { GettingStartedChecklist } from "@/features/help/GettingStartedChecklist";
import { useCan } from "@/features/org/use-me";
import { RangeTabs, SERIES_QUERY_OPTIONS, useSeriesWindow } from "@/features/runtime/MetricsCharts";
import {
	combineNodeSeries,
	formatBytes,
	formatPercent,
	formatTick,
	hasData,
	type Series,
	toPoints,
} from "@/features/runtime/metrics-model";
import { relativeTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { ActivityFeed } from "@/ui/activity-feed";
import { AreaChart } from "@/ui/area-chart";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { Skeleton } from "@/ui/skeleton";
import { Stat } from "@/ui/stat";
import { headlineStats } from "./dashboard-model";

const MAX_CHARTED_NODES = 8;

/** Defined once so TanStack Query can keep the combined result referentially stable between renders. */
function collectSeries(results: { data: Series | undefined }[]) {
	return { series: results.flatMap((r) => (r.data ? [r.data] : [])) };
}

function StatsStrip() {
	const trpc = useTRPC();
	const overview = useQuery({ ...trpc.metrics.overview.queryOptions(), refetchInterval: 15_000 });
	if (overview.isError) {
		return (
			<ErrorState
				title="Could not load the overview"
				error={overview.error}
				onRetry={() => void overview.refetch()}
				retrying={overview.isRefetching}
			/>
		);
	}
	const stats = overview.data ? headlineStats(overview.data) : null;
	return (
		<section
			aria-label="Platform summary"
			className="grid grid-cols-2 gap-x-6 gap-y-8 border-b pb-8 lg:grid-cols-4 lg:gap-x-0 lg:[&>*+*]:border-l lg:[&>*+*]:pl-8 lg:[&>*]:pr-8 lg:[&>*:first-child]:pl-0"
		>
			{stats
				? stats.map((s) => (
						<Stat
							key={s.key}
							label={s.label}
							value={s.value}
							{...(s.unit ? { unit: s.unit } : {})}
							decimals={s.key === "cpu" ? 1 : 0}
							hint={s.hint}
						/>
					))
				: ["a", "b", "c", "d"].map((k) => <Stat key={k} label="" value={0} loading />)}
		</section>
	);
}

function ResourceCharts() {
	const trpc = useTRPC();
	const [rangeId, setRangeId] = useState("1h");
	const range = useSeriesWindow(rangeId);
	const nodes = useInfiniteQuery({
		...trpc.node.list.infiniteQueryOptions(
			{ limit: 100 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined },
		),
		refetchInterval: 15_000,
	});
	const online = useMemo(
		() =>
			(nodes.data?.pages.flatMap((p) => p.items) ?? [])
				.filter((n) => n.status === "online")
				.slice(0, MAX_CHARTED_NODES),
		[nodes.data],
	);
	const results = useQueries({
		queries: online.map((n) => ({
			...trpc.metrics.node.series.queryOptions({
				nodeId: n.id,
				from: range.from,
				to: range.to,
			}),
			...SERIES_QUERY_OPTIONS,
			refetchInterval: 30_000,
		})),
		combine: collectSeries,
	});
	const merged = useMemo(() => combineNodeSeries(results.series), [results.series]);
	const cpu = useMemo(() => toPoints(merged, { cpu: merged.cpuPercent }), [merged]);
	const memory = useMemo(() => toPoints(merged, { used: merged.memoryBytes }), [merged]);
	const xFormatter = (v: string | number) => formatTick(Number(v), range.preset.spanMs);
	const loading = nodes.isPending || (online.length > 0 && results.series.length === 0);
	const empty = online.length === 0 ? "No server is online" : "No samples in this period yet";

	return (
		<section aria-label="Resource usage" className="flex min-w-0 flex-col gap-5">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h2 className="text-[15px] font-medium tracking-tight text-fg">Resources</h2>
					<p className="mt-0.5 text-xs text-muted">
						{online.length === 0
							? "Charts appear once a server is online."
							: `Across ${online.length} online ${online.length === 1 ? "server" : "servers"}. CPU is the average, memory the sum.`}
					</p>
				</div>
				<RangeTabs value={rangeId} onChange={setRangeId} />
			</div>
			<div className="grid gap-8 md:grid-cols-2">
				<div>
					<p className="eyebrow mb-3">CPU</p>
					<AreaChart
						data={hasData(cpu) ? cpu : []}
						loading={loading}
						xKey="t"
						series={[{ key: "cpu", label: "CPU", tone: "accent" }]}
						xFormatter={xFormatter}
						yFormatter={formatPercent}
						emptyLabel={empty}
						height={190}
					/>
				</div>
				<div>
					<p className="eyebrow mb-3">Memory</p>
					<AreaChart
						data={hasData(memory) ? memory : []}
						loading={loading}
						xKey="t"
						series={[{ key: "used", label: "Used", tone: "accent" }]}
						xFormatter={xFormatter}
						yFormatter={formatBytes}
						emptyLabel={empty}
						height={190}
					/>
				</div>
			</div>
		</section>
	);
}

function RecentDeployments() {
	const trpc = useTRPC();
	const navigate = useNavigate();
	const list = useQuery(trpc.deployment.list.queryOptions({ limit: 8 }));
	// Every transition invalidates the list, so the feed shows new rows and status changes as they happen.
	useDeploymentEvents();

	return (
		<section aria-label="Recent deployments" className="min-w-0">
			<div className="mb-3 flex items-center justify-between gap-3">
				<h2 className="text-[15px] font-medium tracking-tight text-fg">Recent deployments</h2>
				<Link
					to="/deployments"
					className="rounded-xs text-xs text-muted underline-offset-4 hover:text-fg hover:underline focus-ring"
				>
					View all
				</Link>
			</div>
			{list.isPending ? (
				<div
					className="flex flex-col gap-2"
					role="status"
					aria-busy="true"
					aria-label="Loading deployments"
				>
					{["a", "b", "c", "d"].map((k) => (
						<Skeleton key={k} className="h-11 w-full" />
					))}
				</div>
			) : list.isError ? (
				<ErrorState
					title="Could not load deployments"
					error={list.error}
					onRetry={() => void list.refetch()}
					retrying={list.isRefetching}
				/>
			) : list.data.items.length === 0 ? (
				<p className="rounded-lg border border-dashed border-line-strong px-4 py-6 text-[13px] text-muted">
					Nothing has been deployed yet. Deploy a service from its page and it will show up here as
					it builds and rolls out.
				</p>
			) : (
				<ActivityFeed
					maxHeight={420}
					onSelect={(item) => void navigate(`/deployments/${item.id}`)}
					items={list.data.items.map((d) => {
						const meta = STATUS_META[d.status];
						return {
							id: d.id,
							title: (
								<span className="flex items-center gap-2">
									<span className="truncate">{d.serviceName}</span>
									<span className="num text-xs text-faint">#{d.revision}</span>
								</span>
							),
							detail: `${meta.label}, ${triggerLabel(d.trigger).toLowerCase()} by ${actorLabel(d)}`,
							time: relativeTime(d.queuedAt),
							tone: meta.tone,
							live: meta.live && d.status !== "queued",
						};
					})}
				/>
			)}
		</section>
	);
}

interface QuickAction {
	to: string;
	label: string;
	hint: string;
	icon: Icon;
	allowed: boolean;
}

function QuickActions() {
	const can = useCan();
	const actions: QuickAction[] = [
		{
			to: "/new",
			label: "New app or database",
			hint: "Deploy from Git or an image in a few clicks",
			icon: RocketLaunch,
			allowed: can("service:create"),
		},
		{
			to: "/projects",
			label: "New project",
			hint: "Group services and environments",
			icon: Stack,
			allowed: can("project:create"),
		},
		{
			to: "/nodes?add=1",
			label: "Add a server",
			hint: "Connect Docker or Kubernetes",
			icon: HardDrives,
			allowed: can("node:create"),
		},
		{
			to: "/templates",
			label: "Browse templates",
			hint: "Databases and apps in one click",
			icon: Package,
			allowed: can("template:deploy"),
		},
		{
			to: "/deployments",
			label: "Review deployments",
			hint: "History, logs and rollbacks",
			icon: RocketLaunch,
			allowed: can("deployment:read"),
		},
		{
			to: "/settings/members",
			label: "Invite a teammate",
			hint: "Roles decide what they can do",
			icon: UserPlus,
			allowed: can("member:create"),
		},
	];
	const shown = actions.filter((a) => a.allowed);
	if (shown.length === 0) return null;
	return (
		<section aria-label="Quick actions" className="min-w-0">
			<h2 className="mb-3 text-[15px] font-medium tracking-tight text-fg">Quick actions</h2>
			<ul className="divide-y rounded-lg border">
				{shown.map((a) => (
					<li key={a.to}>
						<Link
							to={a.to}
							className="group flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-white/[0.04] focus-ring"
						>
							<a.icon
								aria-hidden
								className="size-4 shrink-0 text-faint transition-colors group-hover:text-accent"
							/>
							<span className="min-w-0 flex-1">
								<span className="block truncate text-[13px] text-fg">{a.label}</span>
								<span className="block truncate text-xs text-muted">{a.hint}</span>
							</span>
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}

export function OverviewPage() {
	const can = useCan();
	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-8">
			<SectionHeader
				id="overview"
				level={1}
				description="What is running, where, and what changed most recently."
			/>
			<GettingStartedChecklist variant="overview" />
			{can.loaded && !can("service:read") ? null : <StatsStrip />}
			<div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_24rem]">
				<div className="flex min-w-0 flex-col gap-10">
					{can("node:read") ? <ResourceCharts /> : null}
				</div>
				<div className="flex min-w-0 flex-col gap-10">
					{can("deployment:read") ? <RecentDeployments /> : null}
					<QuickActions />
				</div>
			</div>
		</div>
	);
}
