import { ArrowLeft } from "@phosphor-icons/react";
import { Link, useParams } from "react-router";
import { EmptyState } from "@/ui/empty-state";
import { isHelpSectionId } from "./guide-library";
import { guideRoute } from "./guide-text";
import { helpSection } from "./help-sections";
import { useGuideLibrary } from "./use-guide-library";

/** /help/:section: every guide of one section in reading order. */
export function HelpSectionPage() {
	const { section: sectionId } = useParams();
	const library = useGuideLibrary();
	const back = (
		<Link
			to="/help"
			className="mb-6 inline-flex items-center gap-1.5 rounded-xs text-[13px] text-muted hover:text-fg focus-ring"
		>
			<ArrowLeft aria-hidden className="size-3.5" />
			All help
		</Link>
	);

	if (!isHelpSectionId(sectionId)) {
		return (
			<div className="mx-auto w-full max-w-[1200px]">
				{back}
				<EmptyState
					tone="help"
					icon={helpSection("getting-started").icon}
					title="There is no such section"
					description="The guides are grouped into Getting started, Apps and Operate."
				/>
			</div>
		);
	}

	const section = helpSection(sectionId);
	const guides = library.bySection(sectionId);
	return (
		<div data-tone={section.tone} className="mx-auto w-full max-w-[860px]">
			{back}
			<header className="flex items-start gap-4">
				<span
					aria-hidden
					className="grid size-12 shrink-0 place-items-center rounded-xl border border-sec-line bg-sec-bg text-sec"
				>
					<section.icon weight="duotone" className="size-6" />
				</span>
				<div className="min-w-0">
					<h1 className="text-[1.625rem] leading-tight font-semibold tracking-tight text-fg">
						{section.title}
					</h1>
					<p className="mt-1.5 max-w-[60ch] text-[14px] leading-relaxed text-muted">
						{section.description}
					</p>
				</div>
			</header>
			{guides.length === 0 ? (
				<EmptyState
					className="mt-8"
					tone={section.tone}
					icon={section.icon}
					title="No guides in this section yet"
					description="They are on their way. Browse the other sections in the meantime."
				/>
			) : (
				<ol className="mt-8 divide-y rounded-xl border">
					{guides.map((guide, index) => (
						<li key={guide.path}>
							<Link
								to={guideRoute(guide.section, guide.slug)}
								className="group flex items-start gap-4 px-4 py-4 transition-colors hover:bg-white/[0.035] focus-ring sm:px-5"
							>
								<span className="num mt-0.5 w-6 shrink-0 text-right text-[13px] text-sec-fg">
									{index + 1}
								</span>
								<span className="min-w-0 flex-1">
									<span className="block text-[15px] font-medium text-fg group-hover:text-accent">
										{guide.title}
									</span>
									{guide.summary ? (
										<span className="mt-0.5 block text-[13px] leading-relaxed text-muted">
											{guide.summary}
										</span>
									) : null}
								</span>
								<span className="num mt-1 shrink-0 text-[11px] text-faint">
									{guide.minutes} min
								</span>
							</Link>
						</li>
					))}
				</ol>
			)}
		</div>
	);
}
