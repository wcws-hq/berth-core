import type { Command } from "@/ui/command-palette-model";
import { SectionChip } from "@/ui/section-chip";
import type { Guide } from "./guide-library";
import { guideRoute } from "./guide-text";
import { helpSection } from "./help-sections";

/** One palette entry per guide, found by title, summary, tags or section name. */
export function buildHelpCommands(
	guides: readonly Guide[],
	open: (route: string) => void,
): Command[] {
	return guides.map((guide) => {
		const section = helpSection(guide.section);
		return {
			id: `help:${guide.path}`,
			label: guide.title,
			group: "Help",
			icon: <SectionChip id="help" size="sm" />,
			keywords: [...guide.tags, section.title, guide.summary].filter((k) => k !== ""),
			hint: section.title,
			perform: () => open(guideRoute(guide.section, guide.slug)),
		};
	});
}
