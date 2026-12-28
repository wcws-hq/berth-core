import { Waveform } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useMemo, useState } from "react";
import { Link } from "react-router";
import { RangeTabs, SERIES_QUERY_OPTIONS, useSeriesWindow } from "@/features/runtime/MetricsCharts";
import {
	formatBytes,
	formatPercent,
	formatRate,
	formatTick,
	hasData,
	latest,
	toPoints,
} from "@/features/runtime/metrics-model";
import { useTRPC } from "@/lib/trpc";
import { AreaChart } from "@/ui/area-chart";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import { ErrorState } from "@/ui/error-state";
import { SectionHeader } from "@/ui/section-header";
import { Select } from "@/ui/select";
import { Skeleton } from "@/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/ui/table";
import {
	limitLine,
	lowestLimit,
	memoryPercent,
	nearMemoryLimit,
	phaseLabel,
	restartLabel,
	topContainers,
} from "./monitoring-model";

function ChartBlock({
	title,
	current,
	note,
	children,
}: {
	title: string;
	current: string;
	note?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section aria-label={title} className="min-w-0">
			<div className="mb-3 flex items-baseline justify-between gap-3">
				<h3 className="text-[13px] font-medium text-fg">{title}</h3>
				<span className="num text-[13px] text-muted">{current}</span>
			</div>
			{children}
			{note ? <p className="mt-2 text-[12px] text-faint">{note}</p> : null}
		</section>
	);
}

function TopList({
	title,
	rows,
	read,
}: {
	title: string;
	rows: Array<{ id: string; to: string; name: string; value: number | null }>;
	read: (v: number) => string;
}) {
	return (
		<section aria-label={title}>
			<h3 className="mb-2 text-[13px] font-medium text-fg">{title}</h3>
			<ul className="flex flex-col text-[13px]">
				{rows.map((r) => (
					<li key={r.id} className="flex justify-between gap-3 border-b py-1.5">
						<Link to={r.to} className="truncate hover:underline">
							{r.name}
						</Link>
						<span className="num text-muted">
							{r.value === null ? "no reading" : read(r.value)}
						</span>
					</li>
				))}
			</ul>
		</section>
	);
}

export function MonitoringPage() {
	const trpc = useTRPC();
	const [nodeId, setNodeId] = useState("all");
	const [rangeId, setRangeId] = useState("1h");
	const range = useSeriesWindow(rangeId);
	const selected = nodeId === "all" ? undefined : nodeId;
	const nodes = useQuery(trpc.node.list.queryOptions({ limit: 100 }));
	const series = useQuery({
		...trpc.metrics.node.series.queryOptions({ nodeId: selected, from: range.from, to: range.to }),
		...SERIES_QUERY_OPTIONS,
		refetchInterval: 30_000,
	});
	const thresholds = useQuery(trpc.metrics.node.thresholds.queryOptions());
	const containers = useQuery({
		...trpc.metrics.node.containers.queryOptions({ nodeId: selected }),
		refetchInterval: 10_000,
	});

	const data = series.data;
	const cpuLimit = lowestLimit(thresholds.data ?? [], "cpuPercent");
	const memLimit = lowestLimit(thresholds.data ?? [], "memoryPercent");
	const diskLimit = lowestLimit(thresholds.data ?? [], "diskPercent");
	const cpu = useMemo(
		() =>
			data
				? toPoints(data, {
						cpu: data.cpuPercent,
						limit: limitLine(data.t.length, cpuLimit?.cpuPercent ?? null),
					})
				: [],
		[data, cpuLimit],
	);
	const memory = useMemo(
		() =>
			data
				? toPoints(data, {
						used: memoryPercent(data),
						limit: limitLine(data.t.length, memLimit?.memoryPercent ?? null),
					})
				: [],
		[data, memLimit],
	);
	const disk = useMemo(() => (data ? toPoints(data, { used: data.diskBytes }) : []), [data]);
	const network = useMemo(
		() => (data ? toPoints(data, { rx: data.netRxBytesPerSec, tx: data.netTxBytesPerSec }) : []),
		[data],
	);
	const x = (v: string | number) => formatTick(Number(v), range.preset.spanMs);
	const common = {
		xKey: "t",
		xFormatter: x,
		loading: series.isPending,
		height: 190,
		emptyLabel: "No samples in this period yet",
	};
	const nodeOptions = [
		{ value: "all", label: "All servers" },
		...(nodes.data?.items ?? []).map((n) => ({ value: n.id, label: n.name })),
	];

	if (nodes.isSuccess && nodes.data.items.length === 0) {
		return (
			<div className="mx-auto w-full max-w-[1400px]">
				<SectionHeader id="monitoring" level={1} />
				<EmptyState
					icon={Waveform}
					title="No servers to monitor"
					description="Connect a Docker server or a Kubernetes cluster. Agents report CPU, memory, disk and network every ten seconds."
					actions={
						<Link className="text-accent underline" to="/nodes">
							Servers and Clusters
						</Link>
					}
				/>
			</div>
		);
	}
	const cpuNow = data ? latest(data.cpuPercent) : null;
	const memNow = data ? latest(memoryPercent(data)) : null;
	const diskNow = data ? latest(data.diskBytes) : null;
	const rxNow = data ? latest(data.netRxBytesPerSec) : null;
	const txNow = data ? latest(data.netTxBytesPerSec) : null;
	const items = containers.data?.items ?? [];
	const crowded = items.filter((c) => nearMemoryLimit(c) !== null);

	return (
		<div className="mx-auto flex w-full max-w-[1400px] flex-col gap-8">
			<SectionHeader
				id="monitoring"
				level={1}
				actions={
					<div className="flex flex-wrap items-center gap-2">
						<Select
							size="sm"
							className="w-52"
							options={nodeOptions}
							value={nodeId}
							onValueChange={setNodeId}
						/>
						<RangeTabs value={rangeId} onChange={setRangeId} />
					</div>
				}
			/>
			{series.isError && !data ? (
				<ErrorState
					title="Could not load metrics"
					error={series.error}
					onRetry={() => void series.refetch()}
				/>
			) : (
				<div className="grid gap-x-10 gap-y-9 xl:grid-cols-2">
					<ChartBlock
						title="CPU"
						current={cpuNow === null ? "no data" : formatPercent(cpuNow)}
						note={
							cpuLimit
								? `Alert "${cpuLimit.name}" fires above ${cpuLimit.cpuPercent}% for ${cpuLimit.minutes} min (red line).`
								: "No notification rule watches CPU."
						}
					>
						<AreaChart
							{...common}
							data={hasData(cpu) ? cpu : []}
							series={[
								{ key: "cpu", label: "CPU", tone: "accent" },
								...(cpuLimit
									? [{ key: "limit", label: "Alert limit", tone: "danger" as const }]
									: []),
							]}
							yFormatter={formatPercent}
						/>
					</ChartBlock>
					<ChartBlock
						title="Memory"
						current={memNow === null ? "no data" : formatPercent(memNow)}
						note={
							memLimit
								? `Alert "${memLimit.name}" fires above ${memLimit.memoryPercent}% for ${memLimit.minutes} min (red line).`
								: "No notification rule watches memory."
						}
					>
						<AreaChart
							{...common}
							data={hasData(memory) ? memory : []}
							series={[
								{ key: "used", label: "Used", tone: "accent" },
								...(memLimit
									? [{ key: "limit", label: "Alert limit", tone: "danger" as const }]
									: []),
							]}
							yFormatter={formatPercent}
						/>
					</ChartBlock>
					<ChartBlock
						title="Disk"
						current={diskNow === null ? "no data" : formatBytes(diskNow)}
						note={
							diskLimit
								? `Alert "${diskLimit.name}" fires when the disk is above ${diskLimit.diskPercent}% for ${diskLimit.minutes} min.`
								: "No notification rule watches disk."
						}
					>
						<AreaChart
							{...common}
							data={hasData(disk) ? disk : []}
							series={[{ key: "used", label: "Used", tone: "accent" }]}
							yFormatter={formatBytes}
						/>
					</ChartBlock>
					<ChartBlock
						title="Network"
						current={
							rxNow === null && txNow === null
								? "no data"
								: `in ${formatRate(rxNow ?? 0)}, out ${formatRate(txNow ?? 0)}`
						}
					>
						<AreaChart
							{...common}
							data={hasData(network) ? network : []}
							series={[
								{ key: "rx", label: "Received", tone: "accent" },
								{ key: "tx", label: "Sent", tone: "muted" },
							]}
							yFormatter={formatRate}
						/>
					</ChartBlock>
				</div>
			)}

			{containers.isPending ? (
				<Skeleton className="h-40 w-full" />
			) : containers.isError ? (
				<ErrorState
					title="Could not load containers"
					error={containers.error}
					onRetry={() => void containers.refetch()}
				/>
			) : items.length === 0 ? (
				<EmptyState
					variant="inline"
					icon={Waveform}
					title="No containers reporting"
					description="A service shows up here within seconds of running on a connected server."
				/>
			) : (
				<>
					<div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
						<TopList
							title="Top by CPU"
							read={formatPercent}
							rows={topContainers(items, "cpu").map((c) => ({
								id: c.serviceId,
								to: `/projects/${c.projectId}/services/${c.serviceId}`,
								name: c.name,
								value: c.cpuPercent,
							}))}
						/>
						<TopList
							title="Top by memory"
							read={formatBytes}
							rows={topContainers(items, "memory").map((c) => ({
								id: c.serviceId,
								to: `/projects/${c.projectId}/services/${c.serviceId}`,
								name: c.name,
								value: c.memoryBytes,
							}))}
						/>
					</div>
					{crowded.length > 0 ? (
						<p role="alert" className="border-l-2 border-warn pl-3 text-[13px] text-muted">
							{crowded.length === 1 ? `${crowded[0]?.name} is` : `${crowded.length} services are`}{" "}
							close to the memory limit. The server stops a container that goes over it and Berth
							restarts it. Raise the memory on the service and redeploy.
						</p>
					) : null}
					<section aria-label="Containers">
						<h3 className="mb-2 text-[13px] font-medium text-fg">Containers, live</h3>
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead>Service</TableHead>
									<TableHead>Server</TableHead>
									<TableHead>State</TableHead>
									<TableHead numeric>CPU</TableHead>
									<TableHead numeric>Memory</TableHead>
									<TableHead numeric>Network in / out</TableHead>
									<TableHead numeric>Restarts</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{items.map((c) => (
									<TableRow key={c.serviceId}>
										<TableCell>
											<Link
												to={`/projects/${c.projectId}/services/${c.serviceId}`}
												className="hover:underline"
											>
												{c.name}
											</Link>
											<span className="ml-2 text-faint">
												{c.projectName} / {c.environmentName}
											</span>
										</TableCell>
										<TableCell>{c.nodeName}</TableCell>
										<TableCell>
											<Badge
												tone={
													c.phase === "running" ? "success" : c.phase === null ? "neutral" : "warn"
												}
											>
												{phaseLabel(c)}
											</Badge>
										</TableCell>
										<TableCell numeric className="num">
											{c.cpuPercent === null ? "none" : formatPercent(c.cpuPercent)}
										</TableCell>
										<TableCell numeric className="num">
											{c.memoryBytes === null ? (
												"none"
											) : (
												<>
													{formatBytes(c.memoryBytes)}
													<span className="text-faint">
														{" "}
														of {formatBytes(c.memoryLimitMiB * 1024 * 1024)}
													</span>
													{nearMemoryLimit(c) === null ? null : (
														<Badge tone="warn" className="ml-2">
															near limit
														</Badge>
													)}
												</>
											)}
										</TableCell>
										<TableCell numeric className="num">
											{c.netRxBytesPerSec === null
												? "none"
												: `${formatRate(c.netRxBytesPerSec)} / ${formatRate(c.netTxBytesPerSec ?? 0)}`}
										</TableCell>
										<TableCell numeric className="num">
											{restartLabel(c.restarts)}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</section>
				</>
			)}
		</div>
	);
}
