import { ArrowLeft, ArrowRight, Clock, ListBullets, MagnifyingGlass } from "@phosphor-icons/react";
import { type FormEvent, useCallback, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { Badge } from "@/ui/badge";
import { EmptyState } from "@/ui/empty-state";
import type { Guide } from "./guide-library";
import { isHelpSectionId } from "./guide-library";
import { guideRoute } from "./guide-text";
import { HelpNav } from "./HelpNav";
import { helpSection } from "./help-sections";
import { MarkdownView } from "./MarkdownView";
import { OnThisPage } from "./OnThisPage";
import { useGuideLibrary } from "./use-guide-library";
import { useScrollSpy } from "./use-scroll-spy";

function GuideSearchForm() {
	const navigate = useNavigate();
	const [value, setValue] = useState("");
	function onSubmit(e: FormEvent) {
		e.preventDefault();
		const q = value.trim();
		void navigate(q === "" ? "/help" : `/help?q=${encodeURIComponent(q)}`);
	}
	return (
		<search>
			<form onSubmit={onSubmit} className="relative">
				<MagnifyingGlass
					aria-hidden
					className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-faint"
				/>
				<input
					type="search"
					value={value}
					onChange={(e) => setValue(e.target.value)}
					placeholder="Search guides"
					aria-label="Search the guides"
					autoComplete="off"
					className="h-9 w-full rounded-md border border-line-strong bg-surface-1 pr-2 pl-8 text-[13px] text-fg outline-none placeholder:text-faint focus:border-accent-line focus-visible:ring-2 focus-visible:ring-ring/60 [&::-webkit-search-cancel-button]:hidden"
				/>
			</form>
		</search>
	);
}

function PrevNext({ previous, next }: { previous: Guide | undefined; next: Guide | undefined }) {
	if (!previous && !next) return null;
	const card =
		"group flex min-w-0 flex-col gap-1 rounded-xl border px-4 py-3.5 transition-colors hover:border-white/25 hover:bg-white/[0.03] focus-ring";
	return (
		<nav
			aria-label="Previous and next guide"
			className="mt-14 grid gap-3 border-t pt-8 sm:grid-cols-2"
		>
			{previous ? (
				<Link to={guideRoute(previous.section, previous.slug)} className={card} rel="prev">
					<span className="flex items-center gap-1.5 text-xs text-muted">
						<ArrowLeft aria-hidden className="size-3.5" />
						Previous
					</span>
					<span className="truncate text-[14px] font-medium text-fg group-hover:text-accent">
						{previous.title}
					</span>
				</Link>
			) : (
				<span className="hidden sm:block" />
			)}
			{next ? (
				<Link
					to={guideRoute(next.section, next.slug)}
					className={`${card} sm:items-end sm:text-right`}
					rel="next"
				>
					<span className="flex items-center gap-1.5 text-xs text-muted">
						Next
						<ArrowRight aria-hidden className="size-3.5" />
					</span>
					<span className="max-w-full truncate text-[14px] font-medium text-fg group-hover:text-accent">
						{next.title}
					</span>
				</Link>
			) : null}
		</nav>
	);
}

function GuideNotFound({ sectionId }: { sectionId: string | undefined }) {
	const section = isHelpSectionId(sectionId) ? helpSection(sectionId) : undefined;
	return (
		<div className="mx-auto w-full max-w-[1200px]">
			<EmptyState
				tone="help"
				icon={section?.icon ?? ListBullets}
				title="That guide is not here"
				description="It may have been renamed or not written yet. Search the guides or browse by section."
				actions={
					<>
						<Link
							to="/help"
							className="inline-flex h-8 items-center rounded-md border border-line-strong bg-surface-2 px-3 text-[13px] font-medium text-fg hover:bg-surface-3 focus-ring"
						>
							Back to Help
						</Link>
						{section ? (
							<Link
								to={`/help/${section.id}`}
								className="inline-flex h-8 items-center rounded-md px-3 text-[13px] text-muted hover:text-fg focus-ring"
							>
								All {section.title} guides
							</Link>
						) : null}
					</>
				}
			/>
		</div>
	);
}

/** /help/:section/:slug: one guide with the section list, an outline that follows the reader and previous and next links. */
export function GuidePage() {
	const { section: sectionId, slug } = useParams();
	const library = useGuideLibrary();
	const guide = sectionId && slug ? library.find(sectionId, slug) : undefined;
	const headings = useMemo(
		() => guide?.headings.filter((h) => h.depth === 2 || h.depth === 3) ?? [],
		[guide],
	);
	const ids = useMemo(() => headings.map((h) => h.id), [headings]);
	const activeId = useScrollSpy(ids);
	const hasGuide = useCallback(
		(section: string, target: string) => library.find(section, target) !== undefined,
		[library],
	);

	if (!guide) return <GuideNotFound sectionId={sectionId} />;
	const section = helpSection(guide.section);
	const { previous, next } = library.neighbors(guide);

	return (
		<div
			data-tone={section.tone}
			className="mx-auto grid w-full max-w-[1400px] grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-6 lg:grid-cols-[14.5rem_minmax(0,1fr)] xl:grid-cols-[14.5rem_minmax(0,1fr)_13.5rem]"
		>
			<div className="lg:sticky lg:top-[calc(var(--topbar-h)+2rem)] lg:max-h-[calc(100dvh-var(--topbar-h)-4rem)] lg:self-start lg:overflow-y-auto lg:pr-2">
				<div className="mb-3">
					<GuideSearchForm />
				</div>
				<details className="group/browse rounded-lg border lg:hidden">
					<summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-[13px] font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-sec [&::-webkit-details-marker]:hidden">
						<ListBullets aria-hidden className="size-4 text-sec" />
						Browse all guides
					</summary>
					<div className="border-t p-2">
						<HelpNav library={library} currentSection={guide.section} />
					</div>
				</details>
				<HelpNav library={library} currentSection={guide.section} className="max-lg:hidden" />
			</div>

			<article className="min-w-0">
				<header className="max-w-[72ch]">
					<p className="flex items-center gap-2 text-[11px] font-medium tracking-[0.12em] text-sec-fg uppercase">
						<section.icon aria-hidden weight="duotone" className="size-4" />
						<Link to={`/help/${section.id}`} className="rounded-xs hover:underline focus-ring">
							{section.title}
						</Link>
					</p>
					<h1 className="mt-2 text-[1.625rem] leading-tight font-semibold tracking-tight text-fg sm:text-[1.875rem]">
						{guide.title}
					</h1>
					{guide.summary ? (
						<p className="mt-2 text-[15px] leading-relaxed text-muted">{guide.summary}</p>
					) : null}
					<div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-muted">
						<span className="inline-flex items-center gap-1.5">
							<Clock aria-hidden className="size-3.5" />
							<span className="num">{guide.minutes}</span> min read
						</span>
						{guide.audience ? (
							<Badge tone="accent" className="capitalize">
								{guide.audience}
							</Badge>
						) : null}
						{guide.tags.slice(0, 4).map((tag) => (
							<Badge key={tag} mono>
								{tag}
							</Badge>
						))}
					</div>
				</header>
				{headings.length > 1 ? (
					<details className="mt-5 max-w-[72ch] rounded-lg border xl:hidden">
						<summary className="cursor-pointer list-none px-3 py-2.5 text-[13px] font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-sec [&::-webkit-details-marker]:hidden">
							On this page
						</summary>
						<OnThisPage headings={headings} activeId={undefined} className="border-t px-3 py-3" />
					</details>
				) : null}
				<div className="mt-8 max-w-[72ch]">
					<MarkdownView body={guide.body} section={guide.section} hasGuide={hasGuide} />
					<PrevNext previous={previous} next={next} />
				</div>
			</article>

			<aside className="hidden xl:block">
				<div className="sticky top-[calc(var(--topbar-h)+2rem)] max-h-[calc(100dvh-var(--topbar-h)-4rem)] overflow-y-auto">
					<OnThisPage headings={headings} activeId={activeId} />
				</div>
			</aside>
		</div>
	);
}
