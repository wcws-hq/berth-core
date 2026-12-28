import type { ReactNode } from "react";
import { HelpLink } from "@/features/help/HelpLink";
import { helpRouteFor } from "@/features/help/help-links";
import { cn } from "@/lib/cn";
import { SectionChip } from "./section-chip";
import { type SectionKey, sectionMeta } from "./section-map";

export interface SectionHeaderProps {
	id: SectionKey;
	/** Defaults to the section's label. */
	title?: ReactNode;
	/** Defaults to the section's description; `null` hides it. */
	description?: ReactNode | null;
	/** Buttons and filters for the section. Buttons using the `tint` variant pick up its colour. */
	actions?: ReactNode;
	/**
	 * The section whose guide the "Guide" link opens. Defaults to `id`; pass another section where the
	 * page header stands for a different one, or `false` to show no link.
	 */
	help?: SectionKey | false;
	/** `1` makes the title the page's h1 (top-level pages); detail sections keep the default h2. */
	level?: 1 | 2;
	className?: string;
}

export function SectionHeader({
	id,
	title,
	description,
	actions,
	level = 2,
	help,
	className,
}: SectionHeaderProps) {
	const meta = sectionMeta(id);
	const text = description === undefined ? meta.description : description;
	const Heading = level === 1 ? "h1" : "h2";
	const helpTopic = help === undefined ? id : help;
	const guide =
		helpTopic !== false && helpRouteFor(helpTopic) !== undefined ? (
			<HelpLink topic={helpTopic} />
		) : null;
	const hasToolbar = Boolean(actions) || guide !== null;
	return (
		<header data-tone={meta.tone} className={cn("flex flex-col gap-3", className)}>
			<div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3.5 gap-y-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
				<SectionChip id={id} size="lg" />
				<div className="flex min-h-9 min-w-0 flex-col justify-center">
					<Heading
						className={cn(
							"leading-tight font-semibold tracking-tight text-fg",
							level === 1 ? "text-xl" : "text-[15px]",
						)}
					>
						{title ?? meta.label}
					</Heading>
					{text ? (
						<p className="mt-1 max-w-[64ch] text-[13px] leading-relaxed text-muted">{text}</p>
					) : null}
				</div>
				{hasToolbar ? (
					<div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-1 sm:justify-end">
						{actions}
						{guide}
					</div>
				) : null}
			</div>
			<div
				aria-hidden
				className="h-px bg-linear-to-r from-sec-line via-sec-line/25 to-transparent"
			/>
		</header>
	);
}
