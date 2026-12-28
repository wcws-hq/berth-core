import type { Guide } from "./guide-library";

/** A half-open range `[start, end)` of characters to highlight. */
export type Range = readonly [start: number, end: number];

interface Snippet {
	text: string;
	marks: readonly Range[];
}

export interface GuideHit {
	guide: Guide;
	score: number;
	/** Where the query matches in the title, for highlighting. */
	titleMarks: readonly Range[];
	/** A short excerpt around the first match in the body; null when only the title, tags or summary match. */
	snippet: Snippet | null;
}

const SNIPPET_BEFORE = 55;
const SNIPPET_LENGTH = 170;
/** Occurrences considered when choosing the best place for an excerpt. */
const MAX_ANCHORS = 60;

/** Lower case words of a query. Hyphens and dots stay inside a word (`.env`, `docker-compose`). */
export function queryTokens(query: string): string[] {
	return [...new Set(query.toLowerCase().split(/[^\p{L}\p{N}._-]+/u))].filter(
		(t) => t.replace(/[._-]/g, "") !== "",
	);
}

/** The forms of a word that count as a hit: itself and a version without a plural ending. */
function variants(token: string): string[] {
	const forms = [token];
	if (token.length > 3 && token.endsWith("ies")) forms.push(`${token.slice(0, -3)}y`);
	else if (token.length > 3 && token.endsWith("es")) forms.push(token.slice(0, -2));
	if (token.length > 3 && token.endsWith("s")) forms.push(token.slice(0, -1));
	return forms;
}

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Every place any form of `token` occurs in `lower`; a hit inside a longer word covers the whole word. */
function occurrences(lower: string, token: string): Range[] {
	const out: Range[] = [];
	for (const form of variants(token)) {
		for (let at = lower.indexOf(form); at !== -1; at = lower.indexOf(form, at + 1)) {
			let end = at + form.length;
			while (isWordChar(lower[end])) end++;
			out.push([at, end]);
		}
	}
	return out;
}

function mergeRanges(ranges: readonly Range[]): Range[] {
	const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: [number, number][] = [];
	for (const [start, end] of sorted) {
		const last = merged[merged.length - 1];
		if (last && start <= last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	return merged;
}

/** Highlight ranges of every query word in `text`. */
export function markRanges(text: string, tokens: readonly string[]): Range[] {
	const lower = text.toLowerCase();
	return mergeRanges(tokens.flatMap((t) => occurrences(lower, t)));
}

/** The slice of `text` shown around `anchor`, starting and ending on word boundaries. */
function windowAround(text: string, anchor: number): Range {
	let start = Math.max(0, anchor - SNIPPET_BEFORE);
	while (start > 0 && start < anchor && isWordChar(text[start - 1])) start++;
	let end = Math.min(text.length, start + SNIPPET_LENGTH);
	while (end < text.length && end > anchor && isWordChar(text[end])) end--;
	return [start, end];
}

/** An excerpt of `text` around the place where the most query words are close together. */
function excerpt(text: string, tokens: readonly string[]): Snippet | null {
	const lower = text.toLowerCase();
	const anchors = [...new Set(tokens.flatMap((t) => occurrences(lower, t).map(([s]) => s)))]
		.sort((a, b) => a - b)
		.slice(0, MAX_ANCHORS);
	const first = anchors[0];
	if (first === undefined) return null;
	let best = { anchor: first, covered: -1 };
	for (const anchor of anchors) {
		const [from, to] = windowAround(text, anchor);
		const near = lower.slice(from, to);
		const covered = tokens.filter((t) => occurrences(near, t).length > 0).length;
		if (covered > best.covered) best = { anchor, covered };
		if (covered === tokens.length) break;
	}
	const [start, end] = windowAround(text, best.anchor);
	const lead = start > 0 ? "..." : "";
	const tail = end < text.length ? "..." : "";
	const shown = `${lead}${text.slice(start, end).trim()}${tail}`;
	return { text: shown, marks: markRanges(shown, tokens) };
}

interface Weights {
	title: number;
	tag: number;
	summary: number;
	heading: number;
	body: number;
}

const WEIGHTS: Weights = { title: 60, tag: 30, summary: 24, heading: 14, body: 4 };

function scoreToken(token: string, lower: Lowered): number {
	let score = 0;
	const inTitle = occurrences(lower.title, token);
	if (inTitle.length > 0) {
		score += WEIGHTS.title;
		const [start] = inTitle[0] as Range;
		if (start === 0 || !isWordChar(lower.title[start - 1])) score += 20;
		if (lower.title === token) score += 40;
	}
	if (lower.tags.some((tag) => variants(token).includes(tag))) score += WEIGHTS.tag;
	else if (lower.tags.some((tag) => occurrences(tag, token).length > 0)) score += WEIGHTS.tag / 2;
	if (occurrences(lower.summary, token).length > 0) score += WEIGHTS.summary;
	if (lower.headings.some((h) => occurrences(h, token).length > 0)) score += WEIGHTS.heading;
	const inBody = occurrences(lower.text, token).length;
	if (inBody > 0) score += WEIGHTS.body + Math.min(inBody, 6);
	return score;
}

interface Lowered {
	title: string;
	summary: string;
	tags: string[];
	headings: string[];
	text: string;
}

const lowerCache = new WeakMap<Guide, Lowered>();

function lowered(guide: Guide): Lowered {
	const cached = lowerCache.get(guide);
	if (cached) return cached;
	const made: Lowered = {
		title: guide.title.toLowerCase(),
		summary: guide.summary.toLowerCase(),
		tags: guide.tags.map((t) => t.toLowerCase()),
		headings: guide.headings.map((h) => h.text.toLowerCase()),
		text: guide.text.toLowerCase(),
	};
	lowerCache.set(guide, made);
	return made;
}

/**
 * Finds the guides that contain every word of `query` somewhere in the title, summary, tags,
 * headings or body, best first. A hit in the title outranks one in a tag, the summary, a heading
 * and finally the body. An empty query returns nothing.
 */
export function searchGuides(guides: readonly Guide[], query: string, limit = 30): GuideHit[] {
	const tokens = queryTokens(query);
	if (tokens.length === 0) return [];
	const hits: GuideHit[] = [];
	for (const guide of guides) {
		const lower = lowered(guide);
		let total = 0;
		let everyWord = true;
		for (const token of tokens) {
			const score = scoreToken(token, lower);
			if (score === 0) {
				everyWord = false;
				break;
			}
			total += score;
		}
		if (!everyWord) continue;
		const phrase = tokens.join(" ");
		if (tokens.length > 1 && lower.title.includes(phrase)) total += 50;
		hits.push({
			guide,
			score: total,
			titleMarks: markRanges(guide.title, tokens),
			snippet: excerpt(guide.text, tokens),
		});
	}
	hits.sort((a, b) => b.score - a.score || a.guide.order - b.guide.order);
	return hits.slice(0, limit);
}
