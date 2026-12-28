import { ArrowDownRight, ArrowUpRight, Minus } from "@phosphor-icons/react";
import { cn } from "@/lib/cn";
import { Skeleton } from "@/ui/skeleton";
import { Sparkline, type Tone } from "@/ui/sparkline";
import { type DeltaDirection, type DeltaTone, formatDelta, type StatDelta } from "@/ui/stat-model";
import { MetricValue } from "@/ui/text-motion";

export interface StatProps {
	label: string;
	value: number | string;
	unit?: string;
	prefix?: string;
	decimals?: number;
	delta?: StatDelta;
	sparkline?: number[];
	hint?: string;
	loading?: boolean;
	className?: string;
}

const DELTA_ICON = { up: ArrowUpRight, down: ArrowDownRight, flat: Minus } satisfies Record<
	DeltaDirection,
	unknown
>;

const DELTA_CLASS: Record<DeltaTone, string> = {
	success: "bg-success-soft text-success",
	danger: "bg-danger-soft text-danger",
	muted: "bg-white/[0.06] text-muted",
};

const SPARK_TONE: Record<DeltaTone, Tone> = {
	success: "success",
	danger: "danger",
	muted: "muted",
};

const VALUE_CLASS = "font-mono text-[28px] font-medium leading-none tracking-tight text-fg";

export function Stat({
	label,
	value,
	unit,
	prefix,
	decimals,
	delta,
	sparkline,
	hint,
	loading,
	className,
}: StatProps) {
	if (loading) {
		return (
			<div className={cn("flex items-end justify-between gap-4", className)} aria-busy="true">
				<div className="space-y-2.5">
					<Skeleton className="h-3 w-20" />
					<Skeleton className="h-7 w-28" />
					<Skeleton className="h-3 w-16" />
				</div>
				<Skeleton className="h-7 w-20" />
			</div>
		);
	}

	const view = delta ? formatDelta(delta) : null;
	const DeltaIcon = view ? DELTA_ICON[view.direction] : null;

	return (
		<div className={cn("flex items-end justify-between gap-4", className)}>
			<div className="min-w-0">
				<p className="eyebrow">{label}</p>
				<p className="mt-2 flex items-baseline gap-1.5">
					{typeof value === "number" ? (
						<MetricValue
							value={value}
							decimals={decimals}
							prefix={prefix}
							duration={1.2}
							className={VALUE_CLASS}
							whenVisible
						/>
					) : (
						<span className={VALUE_CLASS}>
							{prefix}
							{value}
						</span>
					)}
					{unit && <span className="num text-sm text-faint">{unit}</span>}
				</p>
				{(view || hint) && (
					<p className="mt-2 flex items-center gap-2 text-xs text-faint">
						{view && DeltaIcon && (
							<span
								className={cn(
									"num inline-flex items-center gap-0.5 rounded-sm px-1.5 py-0.5 font-medium",
									DELTA_CLASS[view.tone],
								)}
							>
								<DeltaIcon aria-hidden size={12} weight="bold" />
								<span className="sr-only">
									{view.direction === "flat"
										? "No change"
										: view.direction === "up"
											? "Up"
											: "Down"}
								</span>
								{view.text}
							</span>
						)}
						{hint && <span className="truncate">{hint}</span>}
					</p>
				)}
			</div>
			{sparkline && sparkline.length > 0 && (
				<Sparkline
					data={sparkline}
					width={88}
					height={36}
					tone={view ? SPARK_TONE[view.tone] : "accent"}
					ariaLabel={`${label} trend`}
					className="mb-0.5"
				/>
			)}
		</div>
	);
}
