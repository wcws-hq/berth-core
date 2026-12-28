import { keepPreviousData } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { AreaChart } from "@/ui/area-chart";
import { ErrorState } from "@/ui/error-state";
import { Tabs, TabsList, TabsTrigger } from "@/ui/tabs";
import {
	findRange,
	formatBytes,
	formatPercent,
	formatRate,
	formatTick,
	hasData,
	latest,
	RANGES,
	REFRESH_MS,
	type ReplicaStep,
	rangeWindow,
	replicasAt,
	type Series,
	toPoints,
} from "./metrics-model";

/** The selected preset plus a query window that slides forward every refresh interval. */
export function useSeriesWindow(rangeId: string) {
	const preset = findRange(rangeId);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), REFRESH_MS);
		return () => window.clearInterval(timer);
	}, []);
	return { preset, ...rangeWindow(preset, now) };
}

/** Keep the previous window's data on screen while the next one loads, so charts do not flash. */
export const SERIES_QUERY_OPTIONS = { placeholderData: keepPreviousData } as const;

export function RangeTabs({ value, onChange }: { value: string; onChange: (id: string) => void }) {
	return (
		<Tabs value={value} onValueChange={onChange}>
			<TabsList aria-label="Time range">
				{RANGES.map((r) => (
					<TabsTrigger key={r.id} value={r.id}>
						{r.label}
					</TabsTrigger>
				))}
			</TabsList>
		</Tabs>
	);
}

function ChartSection({
	title,
	current,
	children,
}: {
	title: string;
	current: ReactNode;
	children: ReactNode;
}) {
	return (
		<section aria-label={title} className="min-w-0">
			<div className="mb-3 flex items-baseline justify-between gap-3">
				<h3 className="text-[13px] font-medium text-fg">{title}</h3>
				<span className="num text-[13px] text-muted">{current}</span>
			</div>
			{children}
		</section>
	);
}

export interface MetricsChartsProps {
	series: Series | undefined;
	loading: boolean;
	error: unknown;
	onRetry: () => void;
	spanMs: number;
	emptyLabel: string;
	/** Memory is limited per container for services and per host for nodes. */
	memoryTitle?: string;
	/** Replica count steps (`autoscale.replicaSeries`), drawn over the CPU chart. Services only. */
	replicas?: readonly ReplicaStep[];
	/** Nodes do not report network counters; drop the empty chart instead of showing a blank block. */
	hideEmptyNetwork?: boolean;
}

/** CPU, memory and network charts for one node or one service, from `metrics.*.series`. */
export function MetricsCharts({
	series,
	loading,
	error,
	onRetry,
	spanMs,
	emptyLabel,
	memoryTitle = "Memory",
	replicas,
	hideEmptyNetwork = false,
}: MetricsChartsProps) {
	const hasReplicas = replicas !== undefined && replicas.length > 0;
	const cpu = useMemo(() => {
		if (!series) return [];
		const counts = replicas ? replicasAt(replicas, series.t) : [];
		return toPoints(series, { cpu: series.cpuPercent, replicas: counts });
	}, [series, replicas]);
	const memory = useMemo(
		() => (series ? toPoints(series, { used: series.memoryBytes }) : []),
		[series],
	);
	const network = useMemo(
		() =>
			series ? toPoints(series, { rx: series.netRxBytesPerSec, tx: series.netTxBytesPerSec }) : [],
		[series],
	);
	if (error && !series) {
		return (
			<ErrorState
				title="Could not load metrics"
				error={error}
				onRetry={onRetry}
				description="Agents report samples every few seconds; charts fill in shortly after a node connects."
			/>
		);
	}

	const xFormatter = (v: string | number) => formatTick(Number(v), spanMs);
	const empty = emptyLabel;
	const cpuNow = series ? latest(series.cpuPercent) : null;
	const memNow = series ? latest(series.memoryBytes) : null;
	const memLimit = series ? latest(series.memoryLimitBytes) : null;
	const rxNow = series ? latest(series.netRxBytesPerSec) : null;
	const txNow = series ? latest(series.netTxBytesPerSec) : null;

	return (
		<div className="grid gap-x-10 gap-y-9 xl:grid-cols-2">
			<ChartSection title="CPU" current={cpuNow === null ? "no data" : formatPercent(cpuNow)}>
				<AreaChart
					data={series?.cpuPercent.some((v) => v !== null) ? cpu : []}
					loading={loading}
					xKey="t"
					series={[{ key: "cpu", label: "CPU", tone: "accent" }]}
					overlay={hasReplicas ? { key: "replicas", label: "Replicas", tone: "warn" } : undefined}
					xFormatter={xFormatter}
					yFormatter={formatPercent}
					emptyLabel={empty}
					height={200}
				/>
			</ChartSection>
			<ChartSection
				title={memoryTitle}
				current={
					memNow === null
						? "no data"
						: memLimit
							? `${formatBytes(memNow)} of ${formatBytes(memLimit)}`
							: formatBytes(memNow)
				}
			>
				<AreaChart
					data={hasData(memory) ? memory : []}
					loading={loading}
					xKey="t"
					series={[{ key: "used", label: "Used", tone: "accent" }]}
					xFormatter={xFormatter}
					yFormatter={formatBytes}
					emptyLabel={empty}
					height={200}
				/>
			</ChartSection>
			{hideEmptyNetwork && !loading && !hasData(network) ? null : (
				<div className="xl:col-span-2">
					<ChartSection
						title="Network"
						current={
							rxNow === null && txNow === null
								? "no data"
								: `in ${formatRate(rxNow ?? 0)}, out ${formatRate(txNow ?? 0)}`
						}
					>
						<AreaChart
							data={hasData(network) ? network : []}
							loading={loading}
							xKey="t"
							series={[
								{ key: "rx", label: "Received", tone: "accent" },
								{ key: "tx", label: "Sent", tone: "muted" },
							]}
							xFormatter={xFormatter}
							yFormatter={formatRate}
							emptyLabel={empty}
							height={200}
						/>
					</ChartSection>
				</div>
			)}
		</div>
	);
}
