import type { ReactNode } from "react";
import { HelpLink } from "@/features/help/HelpLink";
import { helpRouteFor } from "@/features/help/help-links";
import { SectionChip } from "@/ui/section-chip";
import { type SectionKey, sectionMeta } from "@/ui/section-map";

/**
 * Heading row of a settings tab that owns a full-width list. Pass `section` for the tab's own
 * heading to carry its colour, icon and guide link; leave it out for a secondary heading further down.
 */
export function SectionHeader({
	title,
	description,
	actions,
	section,
}: {
	title: string;
	description: ReactNode;
	actions?: ReactNode;
	section?: SectionKey;
}) {
	const guide =
		section && helpRouteFor(section) !== undefined ? <HelpLink topic={section} /> : null;
	return (
		<div
			data-tone={section ? sectionMeta(section).tone : undefined}
			className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"
		>
			<div className="flex min-w-0 items-start gap-3">
				{section ? <SectionChip id={section} size="md" /> : null}
				<div className="min-w-0">
					<h2 className="text-[14px] font-medium tracking-tight text-fg">{title}</h2>
					<p className="mt-1 max-w-[62ch] text-[13px] leading-relaxed text-muted">{description}</p>
				</div>
			</div>
			{actions || guide ? (
				<div className="flex shrink-0 items-center gap-2">
					{actions}
					{guide}
				</div>
			) : null}
		</div>
	);
}
