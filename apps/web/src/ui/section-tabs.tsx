import * as TabsPrimitive from "@radix-ui/react-tabs";
import { motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/cn";
import { ScrollFadeX } from "./scroll-fade";
import { SectionChip } from "./section-chip";
import { type SectionKey, sectionMeta } from "./section-map";
import { StatusDot, type StatusTone } from "./status-dot";
import { useTabsState } from "./tabs";

/** What a tab shows after its label, when there is data worth a glance. */
export type TabBadge =
	| { kind: "count"; value: number; label: string }
	| { kind: "live"; label: string }
	| { kind: "dot"; tone: StatusTone; label: string };

export interface SectionTabItem {
	id: SectionKey;
	badge?: TabBadge;
}

const COUNT_CAP = 99;

/** The text of a count badge, or null when there is nothing to count. */
export function countBadgeText(value: number): string | null {
	if (value <= 0) return null;
	return value > COUNT_CAP ? `${COUNT_CAP}+` : String(value);
}

function Badge({ badge }: { badge: TabBadge }) {
	if (badge.kind === "count") {
		const text = countBadgeText(badge.value);
		if (text === null) return null;
		return (
			<span className="num relative inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full border border-sec-line/60 bg-sec-bg px-1.5 text-[10.5px] leading-none text-sec-fg">
				{text}
				<span className="sr-only"> {badge.label}</span>
			</span>
		);
	}
	return (
		<span className="relative inline-flex items-center">
			<StatusDot
				tone={badge.kind === "live" ? "accent" : badge.tone}
				live={badge.kind === "live"}
			/>
			<span className="sr-only">{badge.label}</span>
		</span>
	);
}

function SectionTab({ item }: { item: SectionTabItem }) {
	const meta = sectionMeta(item.id);
	const state = useTabsState();
	const reduced = useReducedMotion();
	const active = state?.value === item.id;
	return (
		<TabsPrimitive.Trigger
			value={item.id}
			data-tone={meta.tone}
			className={cn(
				"group relative inline-flex h-10 shrink-0 items-center gap-2 rounded-t-lg pr-3 pl-2 text-[13px] font-medium whitespace-nowrap text-muted",
				"transition-colors duration-150 hover:bg-white/[0.04] hover:text-fg data-[state=active]:text-fg",
				"focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sec",
			)}
		>
			{active && state ? (
				<motion.span
					aria-hidden
					layoutId={state.layoutId}
					transition={reduced ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 42 }}
					className="absolute inset-0 rounded-t-lg border border-b-0 border-sec-line bg-linear-to-b from-sec-bg to-transparent after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-sec"
				/>
			) : null}
			<SectionChip
				id={item.id}
				size="sm"
				className="relative border-transparent text-sec/80 transition-colors duration-150 group-hover:text-sec group-data-[state=active]:border-sec-line/60 group-data-[state=active]:text-sec"
			/>
			<span className="relative">{meta.label}</span>
			{item.badge ? <Badge badge={item.badge} /> : null}
		</TabsPrimitive.Trigger>
	);
}

/**
 * The tab bar of a detail page. Each tab takes its icon, label and colour from the section map, so
 * the same section looks the same in the tab bar, its header and the sidebar. Must sit inside `Tabs`.
 */
export function SectionTabList({
	items,
	label,
	className,
}: {
	items: readonly SectionTabItem[];
	label: string;
	className?: string;
}) {
	const state = useTabsState();
	return (
		<ScrollFadeX
			className={cn("shadow-[inset_0_-1px_0_var(--border)]", className)}
			revealSelector='[data-state="active"]'
			revealKey={state?.value}
		>
			<TabsPrimitive.List
				aria-label={label}
				className="flex w-max min-w-full items-end gap-0.5 px-0.5"
			>
				{items.map((item) => (
					<SectionTab key={item.id} item={item} />
				))}
			</TabsPrimitive.List>
		</ScrollFadeX>
	);
}
