import { ChartLineUp } from "@phosphor-icons/react";
import { useReducedMotion } from "motion/react";
import { useId } from "react";
import {
	Area,
	CartesianGrid,
	Line,
	AreaChart as RechartsAreaChart,
	ResponsiveContainer,
	Tooltip,
	type TooltipContentProps,
	XAxis,
	YAxis,
} from "recharts";
import { cn } from "@/lib/cn";
import { Skeleton } from "@/ui/skeleton";
import { TONE_VAR, type Tone } from "@/ui/sparkline";

export interface AreaChartSeries {
	key: string;
	label: string;
	tone?: Tone;
}

export interface AreaChartProps {
	data: Record<string, number | string>[];
	xKey: string;
	series: AreaChartSeries[];
	height?: number;
	yFormatter?: (value: number) => string;
	xFormatter?: (value: string | number) => string;
	stacked?: boolean;
	loading?: boolean;
	emptyLabel?: string;
	className?: string;
	/** A step line on its own right-hand axis, for example the replica count over a CPU chart. */
	overlay?: AreaChartSeries;
}

const TICK = { fill: "var(--text-faint)", fontSize: 11, fontFamily: "var(--font-mono)" } as const;
const defaultY = (value: number): string => value.toLocaleString("en-US");
const defaultX = (value: string | number): string => String(value);

const PALETTE: readonly Tone[] = ["accent", "muted", "warn", "danger", "success"];

/** Series without an explicit tone cycle through the palette. */
export function resolveTone(series: AreaChartSeries, index: number): Tone {
	return series.tone ?? PALETTE[index % PALETTE.length] ?? "accent";
}

interface TooltipProps extends TooltipContentProps {
	series: AreaChartSeries[];
	yFormatter: (value: number) => string;
	xFormatter: (value: string | number) => string;
	overlayKey: string | undefined;
}

function ChartTooltip({
	active,
	payload,
	label,
	series,
	overlayKey,
	yFormatter,
	xFormatter,
}: TooltipProps) {
	if (!active || payload.length === 0) return null;
	return (
		<div className="min-w-36 rounded-md border border-line-strong bg-surface-2 px-2.5 py-2 shadow-pop">
			{label !== undefined && (
				<p className="num mb-1.5 text-[11px] text-faint">{xFormatter(label)}</p>
			)}
			<ul className="space-y-1">
				{payload.map((entry) => {
					const index = series.findIndex((s) => s.key === entry.dataKey);
					const def = series[index];
					if (!def || typeof entry.value !== "number") return null;
					return (
						<li key={def.key} className="flex items-center gap-2 text-xs">
							<span
								aria-hidden
								className="size-1.5 shrink-0 rounded-full"
								style={{ background: TONE_VAR[resolveTone(def, index)] }}
							/>
							<span className="text-muted">{def.label}</span>
							<span className="num ml-auto pl-4 text-fg">
								{def.key === overlayKey ? entry.value : yFormatter(entry.value)}
							</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function Legend({ series }: { series: AreaChartSeries[] }) {
	return (
		<ul className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
			{series.map((s, index) => (
				<li key={s.key} className="flex items-center gap-1.5 text-xs text-muted">
					<span
						aria-hidden
						className="size-2 rounded-full"
						style={{ background: TONE_VAR[resolveTone(s, index)] }}
					/>
					{s.label}
				</li>
			))}
		</ul>
	);
}

export function AreaChart({
	data,
	xKey,
	series,
	height = 220,
	yFormatter = defaultY,
	xFormatter = defaultX,
	stacked = false,
	loading = false,
	emptyLabel = "No data for this period",
	className,
	overlay,
}: AreaChartProps) {
	const reduce = useReducedMotion();
	const uid = useId().replace(/[^\w-]/g, "");

	if (loading) {
		return (
			<div className={className} aria-busy="true" aria-label="Loading chart" role="status">
				<div className="mb-3 flex gap-4">
					<Skeleton className="h-4 w-20" />
					<Skeleton className="h-4 w-16" />
				</div>
				<div style={{ height }} className="[&>span]:h-full">
					<Skeleton className="w-full rounded-lg" />
				</div>
			</div>
		);
	}

	if (data.length === 0) {
		return (
			<div
				style={{ height }}
				className={cn(
					"flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line text-faint",
					className,
				)}
			>
				<ChartLineUp aria-hidden size={20} />
				<p className="text-xs">{emptyLabel}</p>
			</div>
		);
	}

	return (
		<div className={className}>
			<Legend series={overlay ? [...series, overlay] : series} />
			<div style={{ height }}>
				<ResponsiveContainer width="100%" height="100%">
					<RechartsAreaChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
						<defs>
							{series.map((s, index) => (
								<linearGradient key={s.key} id={`${uid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
									<stop
										offset="0%"
										style={{ stopColor: TONE_VAR[resolveTone(s, index)] }}
										stopOpacity={0.28}
									/>
									<stop
										offset="100%"
										style={{ stopColor: TONE_VAR[resolveTone(s, index)] }}
										stopOpacity={0}
									/>
								</linearGradient>
							))}
						</defs>
						<CartesianGrid vertical={false} stroke="var(--border-faint)" />
						<XAxis
							dataKey={xKey}
							tick={TICK}
							tickLine={false}
							axisLine={false}
							tickMargin={8}
							minTickGap={28}
							tickFormatter={xFormatter}
						/>
						<YAxis
							width="auto"
							tick={TICK}
							tickLine={false}
							axisLine={false}
							tickMargin={8}
							tickFormatter={yFormatter}
						/>
						{overlay && (
							<YAxis
								yAxisId="overlay"
								orientation="right"
								width="auto"
								tick={TICK}
								tickLine={false}
								axisLine={false}
								tickMargin={8}
								allowDecimals={false}
								domain={[0, (max: number) => Math.max(2, Math.ceil(max))]}
							/>
						)}
						<Tooltip
							cursor={{ stroke: "var(--border-strong)", strokeWidth: 1 }}
							isAnimationActive={false}
							content={(props) => (
								<ChartTooltip
									{...props}
									series={overlay ? [...series, overlay] : series}
									overlayKey={overlay?.key}
									yFormatter={yFormatter}
									xFormatter={xFormatter}
								/>
							)}
						/>
						{series.map((s, index) => (
							<Area
								key={s.key}
								type="monotone"
								dataKey={s.key}
								stackId={stacked ? "stack" : undefined}
								stroke={TONE_VAR[resolveTone(s, index)]}
								strokeWidth={1.5}
								fill={`url(#${uid}-${s.key})`}
								dot={false}
								activeDot={{ r: 3, strokeWidth: 0, fill: TONE_VAR[resolveTone(s, index)] }}
								isAnimationActive={!reduce}
								animationDuration={600}
							/>
						))}
						{overlay && (
							<Line
								yAxisId="overlay"
								type="stepAfter"
								dataKey={overlay.key}
								stroke={TONE_VAR[overlay.tone ?? "muted"]}
								strokeWidth={1.5}
								strokeDasharray="4 3"
								dot={false}
								activeDot={{ r: 3, strokeWidth: 0, fill: TONE_VAR[overlay.tone ?? "muted"] }}
								connectNulls
								isAnimationActive={!reduce}
								animationDuration={600}
							/>
						)}
					</RechartsAreaChart>
				</ResponsiveContainer>
			</div>
		</div>
	);
}
