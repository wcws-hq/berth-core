import type { PackedDays } from "@wcws/shared";
import { useMemo } from "react";
import { cn } from "@/lib/cn";
import { Badge } from "@/ui/badge";
import { StatusDot } from "@/ui/status-dot";
import { barCells, barSummary, formatUptime, PUBLIC_STATE, type Tone } from "./uptime-model";

/** Ninety days at a glance: one slim cell per day, coloured by how the day went. */
export function UptimeBar({
	packed,
	days,
	className,
}: {
	packed: PackedDays;
	days?: number;
	className?: string;
}) {
	const cells = useMemo(() => barCells(packed, days), [packed, days]);
	return (
		<div
			role="img"
			aria-label={barSummary(cells)}
			className={cn("flex h-7 w-full items-stretch gap-px", className)}
		>
			{cells.map((cell, i) => (
				<span
					// Cells are positional: a day has no id and the list never reorders.
					// biome-ignore lint/suspicious/noArrayIndexKey: positional cells
					key={i}
					title={cell.label}
					className={cn(
						"min-w-0 flex-1 rounded-[2px] opacity-90 transition-opacity hover:opacity-100",
						cell.date === "" ? "bg-line-faint" : PUBLIC_STATE[cell.state].bar,
					)}
				/>
			))}
		</div>
	);
}

/** "90 days ago" on the left, the percentage in the middle, "Today" on the right. */
export function BarCaption({ uptime, days }: { uptime: number | null; days: number }) {
	return (
		<div className="mt-1 flex items-center justify-between text-[11px] text-faint">
			<span>{days} days ago</span>
			<span className="num text-muted">{formatUptime(uptime)}</span>
			<span>Today</span>
		</div>
	);
}

export function ToneBadge({
	tone,
	children,
	live,
}: {
	tone: Tone;
	children: string;
	live?: boolean;
}) {
	return (
		<Badge tone={tone} size="md">
			<StatusDot tone={tone === "neutral" ? "muted" : tone} size="sm" {...(live ? { live } : {})} />
			{children}
		</Badge>
	);
}
