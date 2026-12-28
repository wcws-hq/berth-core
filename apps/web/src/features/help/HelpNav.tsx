import { CaretRight } from "@phosphor-icons/react";
import { NavLink } from "react-router";
import { cn } from "@/lib/cn";
import type { Guide, GuideLibrary } from "./guide-library";
import { guideRoute } from "./guide-text";
import { HELP_SECTIONS } from "./help-sections";

export interface HelpNavProps {
	library: GuideLibrary;
	/** The section that starts open; the others can be opened by hand. */
	currentSection?: string;
	onNavigate?: () => void;
	className?: string;
}

function GuideLinks({ guides, onNavigate }: { guides: readonly Guide[]; onNavigate?: () => void }) {
	return (
		<ul className="flex flex-col gap-px border-l border-sec-line/40 pl-2">
			{guides.map((guide) => (
				<li key={guide.path}>
					<NavLink
						to={guideRoute(guide.section, guide.slug)}
						onClick={onNavigate}
						className={({ isActive }) =>
							cn(
								"block rounded-md px-2 py-1.5 text-[13px] leading-snug text-muted outline-none transition-colors",
								"hover:bg-white/[0.05] hover:text-fg focus-visible:ring-2 focus-visible:ring-sec",
								isActive && "bg-sec-bg text-fg",
							)
						}
					>
						{guide.title}
					</NavLink>
				</li>
			))}
		</ul>
	);
}

/** The three sections and their guides. The section of the open guide starts expanded. */
export function HelpNav({ library, currentSection, onNavigate, className }: HelpNavProps) {
	return (
		<nav aria-label="Guides" className={cn("flex flex-col gap-1", className)}>
			{HELP_SECTIONS.map((section) => {
				const guides = library.bySection(section.id);
				if (guides.length === 0) return null;
				return (
					<details
						key={section.id}
						data-tone={section.tone}
						open={section.id === currentSection}
						className="group/section"
					>
						<summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-2 py-2 text-[11px] font-medium tracking-[0.12em] text-sec-fg uppercase outline-none select-none hover:bg-white/[0.04] focus-visible:ring-2 focus-visible:ring-sec [&::-webkit-details-marker]:hidden">
							<CaretRight
								aria-hidden
								weight="bold"
								className="size-3 transition-transform group-open/section:rotate-90 motion-reduce:transition-none"
							/>
							{section.title}
							<span className="num ml-auto text-faint">{guides.length}</span>
						</summary>
						<div className="pt-1 pb-2 pl-2.5">
							<GuideLinks guides={guides} onNavigate={onNavigate} />
						</div>
					</details>
				);
			})}
		</nav>
	);
}
