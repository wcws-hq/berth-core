import { useEffect, useRef } from "react";
import { NavLink, useLocation } from "react-router";
import { cn } from "@/lib/cn";
import { SectionChip } from "./section-chip";
import { type SectionKey, sectionMeta } from "./section-map";

export interface SectionNavItem {
	id: SectionKey;
	to: string;
}

/**
 * The sub-navigation of a page whose parts are routes of their own (Settings). It is the link
 * counterpart of `SectionTabList`: a row that scrolls sideways on narrow screens and a sticky
 * column from `lg` up, every item with its section chip and a tinted active state.
 */
export function SectionNav({
	items,
	label,
	className,
}: {
	items: readonly SectionNavItem[];
	label: string;
	className?: string;
}) {
	const ref = useRef<HTMLElement>(null);
	const { pathname } = useLocation();

	// Keep the active item in view when the row scrolls sideways. The items can arrive after the
	// first render (they depend on the caller's permissions), so their count is a trigger too.
	// biome-ignore lint/correctness/useExhaustiveDependencies: path and item count are the triggers
	useEffect(() => {
		const nav = ref.current;
		const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
		if (!nav || !active) return;
		const view = nav.getBoundingClientRect();
		const item = active.getBoundingClientRect();
		if (item.right > view.right) nav.scrollLeft += item.right - view.right + 24;
		else if (item.left < view.left) nav.scrollLeft -= view.left - item.left + 24;
	}, [pathname, items.length]);

	return (
		<nav
			ref={ref}
			aria-label={label}
			className={cn(
				"-mx-4 flex gap-1 overflow-x-auto px-4 pb-px [scrollbar-width:none] sm:-mx-6 sm:px-6",
				"lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0",
				className,
			)}
		>
			{items.map((item) => {
				const meta = sectionMeta(item.id);
				return (
					<NavLink
						key={item.id}
						to={item.to}
						data-tone={meta.tone}
						className={({ isActive }) =>
							cn(
								"group/link relative flex h-9 shrink-0 items-center gap-2.5 rounded-md px-2 text-[13px] font-medium whitespace-nowrap text-muted outline-none",
								"transition-colors duration-150 hover:bg-white/[0.05] hover:text-fg motion-reduce:transition-none",
								"focus-visible:ring-2 focus-visible:ring-sec",
								isActive && "bg-sec-bg text-fg hover:bg-sec-bg",
							)
						}
					>
						{({ isActive }) => (
							<>
								{isActive ? (
									<span
										aria-hidden
										className="absolute -bottom-px left-2 h-0.5 w-6 rounded-full bg-sec lg:top-2 lg:bottom-2 lg:-left-px lg:h-auto lg:w-0.5"
									/>
								) : null}
								<SectionChip
									id={item.id}
									size="sm"
									className={cn(
										"transition-colors group-hover/link:border-sec-line",
										!isActive && "border-transparent",
									)}
								/>
								{meta.label}
							</>
						)}
					</NavLink>
				);
			})}
		</nav>
	);
}
