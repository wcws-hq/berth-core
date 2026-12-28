import {
	extractHeadings,
	type Heading,
	parseFrontMatter,
	plainText,
	readingMinutes,
	substituteProductName,
} from "./guide-text";

/** The sections of the guides, in reading order. Each is a folder under docs/help. */
const HELP_SECTION_IDS = ["getting-started", "apps", "operate"] as const;
export type HelpSectionId = (typeof HELP_SECTION_IDS)[number];

export const isHelpSectionId = (value: string | undefined): value is HelpSectionId =>
	(HELP_SECTION_IDS as readonly string[]).includes(value ?? "");

export interface Guide {
	section: HelpSectionId;
	slug: string;
	/** `section/slug`, the key used by links and the help map. */
	path: string;
	title: string;
	summary: string;
	order: number;
	tags: readonly string[];
	audience: string;
	/** Markdown with the product name already substituted and the front matter removed. */
	body: string;
	/** Headings of the body (levels 2 and below are what the page outline shows). */
	headings: readonly Heading[];
	/** The body without markdown syntax, for search. */
	text: string;
	minutes: number;
}

export interface GuideLibrary {
	/** Every guide: section order first, then `order`, then title. */
	guides: readonly Guide[];
	bySection: (section: HelpSectionId) => readonly Guide[];
	find: (section: string, slug: string) => Guide | undefined;
	/** The guide before and after `guide` in reading order. */
	neighbors: (guide: Guide) => { previous: Guide | undefined; next: Guide | undefined };
}

const FILE_KEY = /docs\/help\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const UNORDERED = 1000;

const humanize = (slug: string): string => {
	const words = slug.replace(/-/g, " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
};

const asText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function asTags(value: unknown): string[] {
	if (Array.isArray(value)) return value.map(String).filter((t) => t !== "");
	return typeof value === "string" && value !== "" ? [value] : [];
}

/**
 * Reads one guide. A file with missing or broken front matter is still shown: the title falls
 * back to the file name and the order to the end of its section. Content problems are reported
 * by `pnpm help:check`, never by the app.
 */
function parseGuide(
	section: HelpSectionId,
	slug: string,
	source: string,
	productName: string,
): Guide {
	const parsed = parseFrontMatter(source);
	const body = substituteProductName(parsed.body, productName).trim();
	const { data } = parsed;
	const text = plainText(body);
	return {
		section,
		slug,
		path: `${section}/${slug}`,
		title: substituteProductName(asText(data.title), productName) || humanize(slug),
		summary: substituteProductName(asText(data.summary), productName),
		order: typeof data.order === "number" ? data.order : UNORDERED,
		tags: asTags(data.tags).map((t) => substituteProductName(t, productName)),
		audience: asText(data.audience),
		body,
		headings: extractHeadings(body),
		text,
		minutes: readingMinutes(text),
	};
}

/**
 * Builds the library from the raw files (path to markdown). Paths that are not
 * `docs/help/<section>/<slug>.md` for a known section are ignored.
 */
export function buildLibrary(
	files: Readonly<Record<string, string>>,
	productName: string,
): GuideLibrary {
	const guides: Guide[] = [];
	for (const [file, source] of Object.entries(files)) {
		const match = FILE_KEY.exec(file.replace(/\\/g, "/"));
		const section = match?.[1];
		const slug = match?.[2];
		if (!isHelpSectionId(section) || slug === undefined) continue;
		guides.push(parseGuide(section, slug, source, productName));
	}
	guides.sort(
		(a, b) =>
			HELP_SECTION_IDS.indexOf(a.section) - HELP_SECTION_IDS.indexOf(b.section) ||
			a.order - b.order ||
			a.title.localeCompare(b.title),
	);
	const byPath = new Map(guides.map((g) => [g.path, g]));
	return {
		guides,
		bySection: (section) => guides.filter((g) => g.section === section),
		find: (section, slug) => byPath.get(`${section}/${slug}`),
		neighbors: (guide) => {
			const at = guides.indexOf(guide);
			return { previous: guides[at - 1], next: guides[at + 1] };
		},
	};
}
