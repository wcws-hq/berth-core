import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ScalingActivity } from "@/features/services/ScalingPanels";
import type { ServiceTabContext } from "@/features/services/service-context";
import { useTRPC } from "@/lib/trpc";
import { SectionHeader } from "@/ui/section-header";
import { MetricsCharts, RangeTabs, SERIES_QUERY_OPTIONS, useSeriesWindow } from "./MetricsCharts";

/** CPU, memory and network of the service's containers (`metrics.service.series`), summed over replicas. */
export function MetricsTab({ ctx }: { ctx: ServiceTabContext }) {
	const trpc = useTRPC();
	const [rangeId, setRangeId] = useState("1h");
	const range = useSeriesWindow(rangeId);
	const series = useQuery({
		...trpc.metrics.service.series.queryOptions({
			serviceId: ctx.service.id,
			from: range.from,
			to: range.to,
		}),
		...SERIES_QUERY_OPTIONS,
		refetchInterval: 30_000,
	});
	const replicas = useQuery({
		...trpc.autoscale.replicaSeries.queryOptions({
			serviceId: ctx.service.id,
			from: range.from,
			to: range.to,
		}),
		...SERIES_QUERY_OPTIONS,
		refetchInterval: 30_000,
	});
	return (
		<div className="flex flex-col gap-6">
			<SectionHeader
				id="metrics"
				description="Sampled by the agent every few seconds while the service runs. Gaps mean the service was stopped or its node was offline."
				actions={<RangeTabs value={rangeId} onChange={setRangeId} />}
			/>
			<MetricsCharts
				series={series.data}
				loading={series.isPending}
				error={series.error}
				onRetry={() => void series.refetch()}
				spanMs={range.preset.spanMs}
				replicas={replicas.data?.points}
				emptyLabel="No samples in this period yet"
			/>
			<ScalingActivity serviceId={ctx.service.id} />
		</div>
	);
}
