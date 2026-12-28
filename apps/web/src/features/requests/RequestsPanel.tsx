import { ArrowsLeftRight, WarningCircle } from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { LoadMore } from "@/features/org/LoadMore";
import { RangeTabs, SERIES_QUERY_OPTIONS, useSeriesWindow } from "@/features/runtime/MetricsCharts";
import { formatBytes, formatTick, toPoints } from "@/features/runtime/metrics-model";
import { absoluteTime } from "@/features/services/format";
import { useTRPC } from "@/lib/trpc";
import { AreaChart } from "@/ui/area-chart";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { Input } from "@/ui/input";
import { Select } from "@/ui/select";
import { Stat } from "@/ui/stat";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TableSkeleton,
} from "@/ui/table";
import {
	errorPercent,
	formatCount,
	formatMs,
	formatRatio,
	perMinute,
	STATUS_CLASS_OPTIONS,
	type StatusClassFilter,
	silentSources,
	sourceState,
} from "./requests-model";

function statusTone(status: number): "success" | "info" | "warn" | "danger" {
	if (status >= 500) return "danger";
	if (status >= 400) return "warn";
	if (status >= 300) return "info";
	return "success";
}

function Charts({ serviceId, rangeId }: { serviceId?: string; rangeId: string }) {
	const trpc = useTRPC();
	const range = useSeriesWindow(rangeId);
	const series = useQuery({
		...trpc.requests.series.queryOptions({ serviceId, from: range.from, to: range.to }),
		...SERIES_QUERY_OPTIONS,
		refetchInterval: 30_000,
	});
	const data = series.data;
	const volume = useMemo(() => (data ? toPoints(data, { rpm: perMinute(data) }) : []), [data]);
	const errors = useMemo(() => (data ? toPoints(data, { error: errorPercent(data) }) : []), [data]);
	const latency = useMemo(
		() => (data ? toPoints(data, { p50: data.p50Ms, p95: data.p95Ms }) : []),
		[data],
	);
	const classes = useMemo(
		() =>
			data
				? toPoints(data, {
						ok: data.status2xx,
						redirect: data.status3xx,
						client: data.status4xx,
						server: data.status5xx,
					})
				: [],
		[data],
	);
	if (series.isError && !data) {
		return (
			<ErrorState
				title="Could not load request charts"
				error={series.error}
				onRetry={() => void series.refetch()}
			/>
		);
	}
	const x = (v: string | number) => formatTick(Number(v), range.preset.spanMs);
	const common = {
		xKey: "t",
		xFormatter: x,
		loading: series.isPending,
		height: 180,
		emptyLabel: "No requests in this period",
	};
	return (
		<div className="grid gap-x-10 gap-y-8 xl:grid-cols-2">
			<section aria-label="Requests per minute">
				<h3 className="mb-3 text-[13px] font-medium text-fg">Requests per minute</h3>
				<AreaChart
					{...common}
					data={volume}
					series={[{ key: "rpm", label: "Requests", tone: "accent" }]}
					yFormatter={(v) => v.toFixed(v < 10 ? 1 : 0)}
				/>
			</section>
			<section aria-label="Error rate">
				<h3 className="mb-3 text-[13px] font-medium text-fg">Error rate (5xx)</h3>
				<AreaChart
					{...common}
					data={errors}
					series={[{ key: "error", label: "5xx", tone: "danger" }]}
					yFormatter={(v) => `${v.toFixed(1)}%`}
				/>
			</section>
			<section aria-label="Latency">
				<h3 className="mb-3 text-[13px] font-medium text-fg">Latency percentiles</h3>
				<AreaChart
					{...common}
					data={latency}
					series={[
						{ key: "p50", label: "p50", tone: "accent" },
						{ key: "p95", label: "p95", tone: "warn" },
					]}
					yFormatter={formatMs}
				/>
			</section>
			<section aria-label="Status classes">
				<h3 className="mb-3 text-[13px] font-medium text-fg">Status classes</h3>
				<AreaChart
					{...common}
					data={classes}
					stacked
					series={[
						{ key: "ok", label: "2xx", tone: "success" },
						{ key: "redirect", label: "3xx", tone: "muted" },
						{ key: "client", label: "4xx", tone: "warn" },
						{ key: "server", label: "5xx", tone: "danger" },
					]}
					yFormatter={(v) => formatCount(Math.round(v))}
				/>
			</section>
		</div>
	);
}

function Recent({ serviceId }: { serviceId?: string }) {
	const trpc = useTRPC();
	const [statusClass, setStatusClass] = useState<StatusClassFilter>("all");
	const [path, setPath] = useState("");
	const filters = {
		serviceId,
		statusClass: statusClass === "all" ? undefined : statusClass,
		path: path.trim() === "" ? undefined : path.trim(),
	};
	const query = useInfiniteQuery(
		trpc.requests.recent.infiniteQueryOptions(
			{ ...filters, limit: 50 },
			{ getNextPageParam: (last) => last.nextCursor ?? undefined, refetchInterval: 15_000 },
		),
	);
	const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
	return (
		<section aria-label="Recent requests" className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h3 className="text-[13px] font-medium text-fg">Recent requests</h3>
				<div className="flex flex-wrap gap-2">
					<Input
						aria-label="Filter by path"
						placeholder="Path contains"
						value={path}
						maxLength={200}
						onChange={(e) => setPath(e.target.value)}
						className="w-48"
					/>
					<Select
						size="sm"
						className="w-44"
						options={STATUS_CLASS_OPTIONS}
						value={statusClass}
						onValueChange={(v) => setStatusClass(v as StatusClassFilter)}
					/>
				</div>
			</div>
			{query.isError ? (
				<ErrorState
					title="Could not load recent requests"
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			) : query.isPending ? (
				<TableSkeleton rows={6} columns={6} />
			) : items.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={ArrowsLeftRight}
					title="No matching requests"
					description="Nothing in the recent ring matches. The ring keeps the newest requests of the organization and no query strings."
				/>
			) : (
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Time</TableHead>
							<TableHead>Request</TableHead>
							<TableHead>Service</TableHead>
							<TableHead numeric>Status</TableHead>
							<TableHead numeric>Duration</TableHead>
							<TableHead numeric>Size</TableHead>
							<TableHead>Client</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{items.map((r) => (
							<TableRow key={r.id}>
								<TableCell className="num whitespace-nowrap text-muted" title={absoluteTime(r.ts)}>
									{new Date(r.ts).toLocaleTimeString("en-GB")}
								</TableCell>
								<TableCell className="max-w-[28rem] truncate font-mono text-[12px]">
									<span className="text-muted">{r.method}</span> {r.host}
									{r.path}
								</TableCell>
								<TableCell>
									{r.serviceName ?? <span className="text-faint">unrouted</span>}
								</TableCell>
								<TableCell numeric>
									<Badge tone={statusTone(r.status)} mono>
										{r.status}
									</Badge>
								</TableCell>
								<TableCell numeric className="num">
									{formatMs(r.durationMs)}
								</TableCell>
								<TableCell numeric className="num">
									{formatBytes(r.bytes)}
								</TableCell>
								<TableCell className="num text-muted">
									{r.clientIp === "" ? "unknown" : r.clientIp}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			)}
			<LoadMore
				hasNextPage={query.hasNextPage}
				loading={query.isFetchingNextPage}
				onLoadMore={() => void query.fetchNextPage()}
				shown={items.length}
			/>
		</section>
	);
}

/** Request volume, errors, latency, status classes and the recent requests, for the organization or one service. */
export function RequestsPanel({ serviceId }: { serviceId?: string }) {
	const trpc = useTRPC();
	const [rangeId, setRangeId] = useState("1h");
	const range = useSeriesWindow(rangeId);
	const summary = useQuery({
		...trpc.requests.summary.queryOptions({ serviceId, from: range.from, to: range.to }),
		...SERIES_QUERY_OPTIONS,
		refetchInterval: 30_000,
	});
	if (summary.isError && !summary.data) {
		return (
			<ErrorState
				title="Could not load requests"
				error={summary.error}
				onRetry={() => void summary.refetch()}
			/>
		);
	}
	const s = summary.data;
	const state = s ? sourceState(s) : null;
	const silent = s ? silentSources(s.sources) : [];
	return (
		<div className="flex flex-col gap-8">
			<div className="flex justify-end">
				<RangeTabs value={rangeId} onChange={setRangeId} />
			</div>
			{state === "no-servers" ? (
				<EmptyState
					icon={ArrowsLeftRight}
					title="No servers to collect requests from"
					description="Connect a server. Its edge proxy writes an access log that the agent ships here."
					actions={
						<Link className="text-accent underline" to="/nodes">
							Servers and Clusters
						</Link>
					}
				/>
			) : (
				<>
					<section
						aria-label="Request summary"
						className="grid grid-cols-2 gap-x-6 gap-y-6 border-b pb-6 lg:grid-cols-5"
					>
						<Stat
							label="Requests"
							value={s ? formatCount(s.total) : "0"}
							loading={!s}
							hint={s ? `${s.requestsPerMinute.toFixed(1)} per minute` : undefined}
						/>
						<Stat
							label="Error rate (5xx)"
							value={s ? formatRatio(s.errorRate) : "none"}
							loading={!s}
							hint={s ? `${s.status4xx} client errors` : undefined}
						/>
						<Stat label="Latency p50" value={s ? formatMs(s.p50Ms) : "none"} loading={!s} />
						<Stat label="Latency p95" value={s ? formatMs(s.p95Ms) : "none"} loading={!s} />
						<Stat label="Sent" value={s ? formatBytes(s.bytes) : "0 B"} loading={!s} />
					</section>
					{state === "waiting" ? (
						<EmptyState
							variant="inline"
							icon={WarningCircle}
							title="No request logs received yet"
							description="Nothing has come through the edge proxy since logging started, or the proxy has not been prepared with the access log yet."
						>
							<ul className="mt-2 flex flex-col gap-1 text-[12.5px] text-muted">
								{silent.map((n) => (
									<li key={n.name}>
										<span className="text-fg">{n.name}:</span> {n.hint}
									</li>
								))}
							</ul>
						</EmptyState>
					) : (
						<>
							<Charts serviceId={serviceId} rangeId={rangeId} />
							{s && s.topServices.length > 0 ? (
								<section aria-label="Busiest services">
									<h3 className="mb-2 text-[13px] font-medium text-fg">Busiest services</h3>
									<ul className="grid gap-1 text-[13px] sm:grid-cols-2">
										{s.topServices.map((t) => (
											<li key={t.serviceId} className="flex justify-between gap-3 border-b py-1.5">
												<span>{t.name}</span>
												<span className="num text-muted">
													{formatCount(t.total)} requests, {formatRatio(t.errorRate)} errors
												</span>
											</li>
										))}
									</ul>
								</section>
							) : null}
							<Recent serviceId={serviceId} />
						</>
					)}
				</>
			)}
		</div>
	);
}
