import { cn } from "@/lib/cn";
import type { Heading } from "./guide-text";

export interface OnThisPageProps {
	headings: readonly Heading[];
	activeId: string | undefined;
	className?: string;
}

/** Links to the headings of the open guide, with the one being read marked. */
export function OnThisPage({ headings, activeId, className }: OnThisPageProps) {
	if (headings.length < 2) return null;
	return (
		<nav aria-label="On this page" className={className}>
			<p className="eyebrow mb-2 px-2">On this page</p>
			<ul className="flex flex-col border-l">
				{headings.map((h) => {
					const active = h.id === activeId;
					return (
						<li key={h.id}>
							<a
								href={`#${h.id}`}
								aria-current={active ? "location" : undefined}
								className={cn(
									"-ml-px block border-l py-1 text-[12.5px] leading-snug transition-colors focus-ring",
									h.depth > 2 ? "pl-6" : "pl-3",
									active
										? "border-sec text-fg"
										: "border-transparent text-muted hover:border-line-strong hover:text-fg",
								)}
							>
								{h.text}
							</a>
						</li>
					);
				})}
			</ul>
		</nav>
	);
}
