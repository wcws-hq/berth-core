import { useReducedMotion } from "motion/react";
import { useId } from "react";
import { Area, AreaChart, ReferenceDot, ResponsiveContainer, XAxis, YAxis } from "recharts";
import { cn } from "@/lib/cn";

export type Tone = "accent" | "success" | "warn" | "danger" | "muted";

/** Colours always come from the design tokens so charts follow any future theme change. */
export const TONE_VAR: Record<Tone, string> = {
	accent: "var(--accent)",
	success: "var(--success)",
	warn: "var(--warn)",
	danger: "var(--danger)",
	muted: "var(--text-muted)",
};

export interface SparklineProps {
	data: number[];
	tone?: Tone;
	height?: number;
	width?: number | "100%";
	fill?: boolean;
	className?: string;
	ariaLabel?: string;
}

export function Sparkline({
	data,
	tone = "accent",
	height = 28,
	width = "100%",
	fill = true,
	className,
	ariaLabel,
}: SparklineProps) {
	const reduce = useReducedMotion();
	const gradientId = `spark-${useId().replace(/[^\w-]/g, "")}`;
	const color = TONE_VAR[tone];
	const wrapperStyle = { width, height };

	if (data.length === 0) {
		return (
			<div
				role="img"
				aria-label={ariaLabel ?? "No trend data"}
				style={wrapperStyle}
				className={cn("shrink-0", className)}
			>
				<svg width="100%" height={height} aria-hidden>
					<line
						x1="0"
						x2="100%"
						y1={height / 2}
						y2={height / 2}
						stroke="var(--border-strong)"
						strokeWidth={1}
						strokeDasharray="3 3"
					/>
				</svg>
			</div>
		);
	}

	// A lone point would draw nothing; doubling it gives a flat line ending in the marker.
	const values = data.length === 1 ? [data[0] ?? 0, data[0] ?? 0] : data;
	const points = values.map((value, index) => ({ index, value }));
	const min = Math.min(...values);
	const max = Math.max(...values);
	const pad = max === min ? Math.max(Math.abs(max) * 0.1, 1) : (max - min) * 0.12;
	const lastIndex = points.length - 1;
	const lastValue = values[lastIndex] ?? 0;

	const chart = (
		<AreaChart
			data={points}
			margin={{ top: 4, right: 4, bottom: 4, left: 4 }}
			{...(typeof width === "number" ? { width, height } : {})}
		>
			<defs>
				<linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" style={{ stopColor: color }} stopOpacity={0.24} />
					<stop offset="100%" style={{ stopColor: color }} stopOpacity={0} />
				</linearGradient>
			</defs>
			<XAxis dataKey="index" hide type="number" domain={[0, lastIndex]} />
			<YAxis hide domain={[min - pad, max + pad]} />
			<Area
				type="monotone"
				dataKey="value"
				stroke={color}
				strokeWidth={1.5}
				fill={fill ? `url(#${gradientId})` : "none"}
				dot={false}
				activeDot={false}
				isAnimationActive={!reduce}
				animationDuration={500}
			/>
			<ReferenceDot
				x={lastIndex}
				y={lastValue}
				r={2.5}
				fill={color}
				stroke="var(--bg)"
				strokeWidth={1.5}
				ifOverflow="visible"
			/>
		</AreaChart>
	);

	return (
		<div
			role="img"
			aria-label={ariaLabel ?? `Trend, latest value ${lastValue}`}
			style={wrapperStyle}
			className={cn("shrink-0", className)}
		>
			{typeof width === "number" ? (
				chart
			) : (
				<ResponsiveContainer width="100%" height={height}>
					{chart}
				</ResponsiveContainer>
			)}
		</div>
	);
}
