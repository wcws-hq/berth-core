import { ArrowRight, BookOpen } from "@phosphor-icons/react";
import { useDeferredValue, useMemo } from "react";
import { Link, useSearchParams } from "react-router";
import { cn } from "@/lib/cn";
import { EmptyState } from "@/ui/empty-state";
import { SectionHeader } from "@/ui/section-header";
import { GettingStartedChecklist } from "./GettingStartedChecklist";
import type { Guide, GuideLibrary } from "./guide-library";
import { searchGuides } from "./guide-search";
import { guideRoute } from "./guide-text";
import { HelpSearchBox, SearchResults } from "./HelpSearch";
import { POPULAR_GUIDES } from "./help-links";
import { HELP_SECTIONS, type HelpSectionMeta } from "./help-sections";
import { useGuideLibrary } from "./use-guide-library";

const TILE_GUIDES = 4;

function SectionTile({
	section,
	guides,
	featured,
}: {
	section: HelpSectionMeta;
	guides: readonly Guide[];
	featured: boolean;
}) {
	const shown = guides.slice(0, featured ? TILE_GUIDES + 4 : TILE_GUIDES - 1);
	return (
		<div
			data-tone={section.tone}
			className={cn(
				"group/tile relative flex min-w-0 flex-col overflow-hidden rounded-2xl border border-sec-line/50 p-5 sm:p-6",
				"bg-linear-to-br from-sec-bg via-sec-bg/40 to-transparent",
				"transition-[border-color,transform] duration-200 hover:border-sec motion-safe:hover:-translate-y-0.5",
				featured ? "md:col-span-3 md:row-span-2" : "md:col-span-2",
			)}
		>
			<span
				aria-hidden
				className="mb-4 grid size-11 place-items-center rounded-xl border border-sec-line bg-sec-bg text-sec"
			>
				<section.icon weight="duotone" className="size-6" />
			</span>
			<h2 className="text-lg font-semibold tracking-tight text-fg">
				<Link
					to={`/help/${section.id}`}
					className="rounded-xs outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-sec"
				>
					{section.title}
				</Link>
			</h2>
			<p className="mt-1.5 max-w-[46ch] text-[13px] leading-relaxed text-muted">
				{section.description}
			</p>
			{guides.length === 0 ? (
				<p className="mt-5 text-[13px] text-faint">These guides are on their way.</p>
			) : (
				<ul className="relative mt-5 flex flex-col gap-0.5">
					{shown.map((guide) => (
						<li key={guide.path}>
							<Link
								to={guideRoute(guide.section, guide.slug)}
								className="relative z-10 -mx-2 flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-fg/90 transition-colors hover:bg-white/[0.06] hover:text-fg focus-ring"
							>
								<span className="min-w-0 flex-1 truncate">{guide.title}</span>
								<span className="num shrink-0 text-[11px] text-faint">{guide.minutes} min</span>
							</Link>
						</li>
					))}
				</ul>
			)}
			<p className="mt-auto flex items-center gap-1.5 pt-5 text-xs font-medium text-sec-fg">
				<span className="num">{guides.length}</span> {guides.length === 1 ? "guide" : "guides"}
				<ArrowRight
					aria-hidden
					className="ml-auto size-4 transition-transform group-hover/tile:translate-x-0.5 motion-reduce:transition-none"
				/>
			</p>
		</div>
	);
}

function PopularGuides({ library }: { library: GuideLibrary }) {
	const popular = useMemo(() => {
		const found = POPULAR_GUIDES.flatMap((path) => {
			const [section = "", slug = ""] = path.split("/");
			const guide = library.find(section, slug);
			return guide ? [guide] : [];
		});
		return found.length > 0 ? found : library.guides.slice(0, 6);
	}, [library]);
	if (popular.length === 0) return null;
	return (
		<section aria-labelledby="popular-title" className="min-w-0">
			<h2 id="popular-title" className="mb-3 text-[15px] font-medium tracking-tight text-fg">
				Popular guides
			</h2>
			<ul className="divide-y rounded-xl border">
				{popular.map((guide) => (
					<li key={guide.path}>
						<Link
							to={guideRoute(guide.section, guide.slug)}
							className="group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-white/[0.035] focus-ring"
						>
							<BookOpen aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
							<span className="min-w-0 flex-1">
								<span className="block text-[13.5px] font-medium text-fg group-hover:text-accent">
									{guide.title}
								</span>
								{guide.summary ? (
									<span className="mt-0.5 line-clamp-2 text-xs text-muted">{guide.summary}</span>
								) : null}
							</span>
						</Link>
					</li>
				))}
			</ul>
		</section>
	);
}

/** /help: search, the first steps, popular guides and the three sections. */
export function HelpLandingPage() {
	const library = useGuideLibrary();
	const [params, setParams] = useSearchParams();
	const query = params.get("q") ?? "";
	const deferred = useDeferredValue(query);
	const hits = useMemo(() => searchGuides(library.guides, deferred), [library, deferred]);
	const searching = deferred.trim() !== "";

	function onQuery(next: string) {
		setParams(next === "" ? {} : { q: next }, { replace: true });
	}

	return (
		<div className="mx-auto flex w-full max-w-[1200px] flex-col gap-8">
			<SectionHeader
				id="help"
				level={1}
				help={false}
				description="Step by step guides for every part of the platform, written for people who have never used one."
			/>
			<HelpSearchBox value={query} onChange={onQuery} className="max-w-2xl" />

			{library.guides.length === 0 ? (
				<EmptyState
					icon={BookOpen}
					tone="help"
					title="No guides are installed yet"
					description="The guides are bundled with the app at build time. When they are added, they show up here."
				/>
			) : searching ? (
				<SearchResults query={deferred} hits={hits} />
			) : (
				<>
					<div className="flex flex-wrap items-start gap-x-10 gap-y-8">
						<div className="min-w-0 flex-[1.35_1_26rem] empty:hidden">
							<GettingStartedChecklist variant="help" />
						</div>
						<div className="min-w-0 flex-[1_1_18rem]">
							<PopularGuides library={library} />
						</div>
					</div>
					<section aria-label="Guide sections" className="grid gap-4 md:grid-cols-5">
						{HELP_SECTIONS.map((section, index) => (
							<SectionTile
								key={section.id}
								section={section}
								guides={library.bySection(section.id)}
								featured={index === 0}
							/>
						))}
					</section>
				</>
			)}
		</div>
	);
}
