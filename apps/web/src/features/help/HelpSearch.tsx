import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { Link } from "react-router";
import { cn } from "@/lib/cn";
import type { GuideHit } from "./guide-search";
import { guideRoute } from "./guide-text";
import { helpSection } from "./help-sections";
import { Marked } from "./Marked";

export interface HelpSearchBoxProps {
	value: string;
	onChange: (value: string) => void;
	autoFocus?: boolean;
	className?: string;
}

/** The search field of the Help pages. Typing filters as you go; Escape clears it. */
export function HelpSearchBox({ value, onChange, autoFocus, className }: HelpSearchBoxProps) {
	return (
		<div className={cn("relative", className)}>
			<MagnifyingGlass
				aria-hidden
				className="pointer-events-none absolute top-1/2 left-3.5 size-[18px] -translate-y-1/2 text-faint"
			/>
			<input
				type="search"
				value={value}
				onChange={(e) => onChange(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Escape" && value !== "") {
						e.preventDefault();
						onChange("");
					}
				}}
				// biome-ignore lint/a11y/noAutofocus: the search box is the point of the page and the reader asked to search
				autoFocus={autoFocus}
				placeholder="Search the guides, for example domain or backup"
				aria-label="Search the guides"
				autoComplete="off"
				spellCheck={false}
				className="h-12 w-full rounded-xl border border-line-strong bg-surface-1 pr-11 pl-11 text-[15px] text-fg outline-none transition-colors placeholder:text-faint hover:border-white/25 focus:border-accent-line focus-visible:ring-2 focus-visible:ring-ring/60 [&::-webkit-search-cancel-button]:hidden"
			/>
			{value !== "" ? (
				<button
					type="button"
					onClick={() => onChange("")}
					aria-label="Clear search"
					className="absolute top-1/2 right-2.5 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted transition-colors hover:bg-white/[0.07] hover:text-fg focus-ring"
				>
					<X aria-hidden className="size-4" />
				</button>
			) : null}
		</div>
	);
}

export interface SearchResultsProps {
	query: string;
	hits: readonly GuideHit[];
}

/** The ranked guides for a query, each with the matching words highlighted. */
export function SearchResults({ query, hits }: SearchResultsProps) {
	if (hits.length === 0) {
		return (
			<div role="status" className="rounded-xl border border-dashed border-line-strong px-6 py-10">
				<p className="text-[15px] font-medium text-fg">No guide matches "{query.trim()}"</p>
				<p className="mt-1 max-w-[56ch] text-[13px] text-muted">
					Try fewer or shorter words, or the name of the screen you are on. You can also browse the
					sections instead.
				</p>
			</div>
		);
	}
	return (
		<section aria-label="Search results">
			<p role="status" className="mb-3 text-[13px] text-muted">
				<span className="num text-fg">{hits.length}</span> {hits.length === 1 ? "guide" : "guides"}{" "}
				found
			</p>
			<ul className="divide-y rounded-xl border">
				{hits.map(({ guide, titleMarks, snippet }) => {
					const section = helpSection(guide.section);
					return (
						<li key={guide.path} data-tone={section.tone} className="relative">
							<Link
								to={guideRoute(guide.section, guide.slug)}
								className="group block px-4 py-3.5 transition-colors hover:bg-white/[0.035] focus-ring sm:px-5"
							>
								<span className="flex items-center gap-2 text-[11px] font-medium tracking-[0.1em] text-sec-fg uppercase">
									<section.icon aria-hidden weight="duotone" className="size-3.5" />
									{section.title}
								</span>
								<span className="mt-1 block text-[15px] font-medium text-fg group-hover:text-accent">
									<Marked text={guide.title} marks={titleMarks} />
								</span>
								{snippet ? (
									<span className="mt-1 block max-w-[78ch] text-[13px] leading-relaxed text-muted">
										<Marked text={snippet.text} marks={snippet.marks} />
									</span>
								) : guide.summary ? (
									<span className="mt-1 block max-w-[78ch] text-[13px] leading-relaxed text-muted">
										{guide.summary}
									</span>
								) : null}
							</Link>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
