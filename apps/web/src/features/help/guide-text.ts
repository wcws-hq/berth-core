/**
 * Plain text helpers for the markdown guides under docs/help. This file has no imports on purpose:
 * the Help UI and scripts/check-help.mjs (which loads it straight from source) share it, so the
 * check and the app can never disagree about what a guide looks like.
 */

type FrontMatterValue = string | number | boolean | string[];

export interface ParsedFrontMatter {
	/** True when the file starts with a front matter block that was closed. */
	found: boolean;
	data: Record<string, FrontMatterValue>;
	body: string;
	/** Lines the front matter block occupied, so line numbers in `body` can be mapped back to the file. */
	bodyStartLine: number;
	/** Human-readable problems, one per line of the block that could not be understood. */
	issues: string[];
}

const KEY_LINE = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/;

function unquote(text: string): string {
	const t = text.trim();
	const quote = t[0];
	if ((quote === '"' || quote === "'") && t.length >= 2 && t.endsWith(quote)) return t.slice(1, -1);
	return t;
}

function parseValue(raw: string): FrontMatterValue {
	const text = raw.trim();
	if (text.startsWith("[") && text.endsWith("]")) {
		const inner = text.slice(1, -1).trim();
		return inner === ""
			? []
			: inner
					.split(",")
					.map(unquote)
					.filter((item) => item !== "");
	}
	if (/^-?\d+$/.test(text)) return Number(text);
	if (text === "true") return true;
	if (text === "false") return false;
	return unquote(text);
}

/**
 * Reads the `---` block at the top of a guide. Understands `key: value`, quoted strings, numbers,
 * booleans and `[a, b]` lists, which is all the guide format uses. Never throws: problems are
 * reported in `issues` and the rest of the block is still read.
 */
export function parseFrontMatter(source: string): ParsedFrontMatter {
	const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
	const lines = text.split("\n");
	if (lines[0]?.trim() !== "---") {
		return { found: false, data: {}, body: text, bodyStartLine: 0, issues: [] };
	}
	const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
	if (end === -1) {
		return {
			found: false,
			data: {},
			body: text,
			bodyStartLine: 0,
			issues: ["The front matter block starts with --- but is never closed with ---."],
		};
	}
	const data: Record<string, FrontMatterValue> = {};
	const issues: string[] = [];
	for (let i = 1; i < end; i++) {
		const line = lines[i] ?? "";
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		const match = KEY_LINE.exec(line);
		if (!match) {
			issues.push(`Line ${i + 1} of the front matter is not "key: value".`);
			continue;
		}
		const key = match[1] as string;
		if (key in data) issues.push(`The front matter key "${key}" appears more than once.`);
		data[key] = parseValue(match[2] ?? "");
	}
	return {
		found: true,
		data,
		body: lines.slice(end + 1).join("\n"),
		bodyStartLine: end + 1,
		issues,
	};
}

const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * Calls `visit` for every line outside fenced code blocks, with its 1-based line number.
 * A fence closes only with the same character and at least as many of them.
 */
export function forEachProseLine(body: string, visit: (line: string, lineNumber: number) => void) {
	let fence: string | null = null;
	body
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.forEach((line, index) => {
			const marker = FENCE.exec(line)?.[1];
			if (fence === null) {
				if (marker) {
					fence = marker;
					return;
				}
				visit(line, index + 1);
				return;
			}
			if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
		});
}

/** Removes inline markdown (images, links, code ticks, emphasis) and returns what a reader sees. */
export function stripInline(text: string): string {
	return text
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/`+([^`]*)`+/g, "$1")
		.replace(/(\*\*|__)(.*?)\1/g, "$2")
		.replace(/(^|[^\w])([*_])([^*_\s][^*_]*?)\2(?!\w)/g, "$1$3")
		.replace(/\s+/g, " ")
		.trim();
}

/** The anchor id of a heading: lower case words joined with hyphens. */
export function slugifyHeading(text: string): string {
	const slug = text
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug === "" ? "section" : slug;
}

export interface Heading {
	depth: number;
	/** Visible text without markdown. */
	text: string;
	/** Unique anchor id within the guide. */
	id: string;
	/** 1-based line in the body the heading sits on. */
	line: number;
}

const ATX_HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

/** Every heading outside code blocks, with a unique id (repeats get -2, -3, ...). */
export function extractHeadings(body: string): Heading[] {
	const seen = new Map<string, number>();
	const out: Heading[] = [];
	forEachProseLine(body, (line, lineNumber) => {
		const match = ATX_HEADING.exec(line);
		if (!match) return;
		const text = stripInline(match[2] as string);
		const base = slugifyHeading(text);
		const count = (seen.get(base) ?? 0) + 1;
		seen.set(base, count);
		out.push({
			depth: (match[1] as string).length,
			text,
			id: count === 1 ? base : `${base}-${count}`,
			line: lineNumber,
		});
	});
	return out;
}

export interface BodyLink {
	href: string;
	line: number;
}

/** Inline markdown links and images outside code, in reading order. */
export function extractLinks(body: string): BodyLink[] {
	const out: BodyLink[] = [];
	forEachProseLine(body, (line, lineNumber) => {
		const clean = line.replace(/`[^`]*`/g, "");
		for (const m of clean.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
			out.push({ href: m[1] as string, line: lineNumber });
		}
	});
	return out;
}

export type LinkTarget =
	| { kind: "guide"; section: string; slug: string; hash: string }
	| { kind: "anchor"; hash: string }
	| { kind: "external"; href: string }
	| { kind: "app"; path: string }
	| { kind: "broken"; href: string };

/**
 * Decides where a link inside a guide goes. `[x](../apps/domains.md#https)` written in
 * getting-started/foo.md is the guide `apps/domains`; `https://` links are external; a link to a
 * path inside the console starts with `/`. Anything else (other schemes, files that are not
 * guides, paths that climb out of docs/help) is `broken`.
 */
export function resolveLink(href: string, from: { section: string }): LinkTarget {
	const target = href.trim();
	if (target.startsWith("#")) return { kind: "anchor", hash: target.slice(1) };
	if (/^(?:https?:\/\/|mailto:)/i.test(target)) return { kind: "external", href: target };
	if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) {
		return { kind: "broken", href: target };
	}
	if (target.startsWith("/")) return { kind: "app", path: target };

	const hashAt = target.indexOf("#");
	const pathPart = hashAt === -1 ? target : target.slice(0, hashAt);
	const hash = hashAt === -1 ? "" : target.slice(hashAt + 1);
	if (!pathPart.endsWith(".md")) return { kind: "broken", href: target };

	const stack = [from.section];
	for (const part of pathPart.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (stack.length === 0) return { kind: "broken", href: target };
			stack.pop();
		} else {
			stack.push(part);
		}
	}
	const file = stack[1];
	const section = stack[0];
	if (stack.length !== 2 || section === undefined || file === undefined) {
		return { kind: "broken", href: target };
	}
	return { kind: "guide", section, slug: file.slice(0, -".md".length), hash };
}

/** The in-app route of a guide. */
export const guideRoute = (section: string, slug: string, hash = ""): string =>
	`/help/${section}/${slug}${hash === "" ? "" : `#${hash}`}`;

/** The text of a guide as one searchable string: code kept, markdown syntax removed. */
export function plainText(body: string): string {
	const parts: string[] = [];
	let fence: string | null = null;
	for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
		const marker = FENCE.exec(line)?.[1];
		if (fence === null && marker) {
			fence = marker;
			continue;
		}
		if (fence !== null) {
			if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
			else if (line.trim() !== "") parts.push(line.trim());
			continue;
		}
		const cleaned = stripInline(
			line
				.replace(/^\s{0,3}(?:>\s?)+/, "")
				.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
				.replace(/^\s{0,3}#{1,6}\s+/, "")
				.replace(/^\s*\|?[-:| ]+\|?\s*$/, "")
				.replace(/\|/g, " "),
		);
		if (cleaned !== "") parts.push(cleaned);
	}
	return parts.join(" ");
}

const WORDS_PER_MINUTE = 200;

/** Whole minutes to read `text`, never less than one. */
export function readingMinutes(text: string): number {
	const words = text.split(/\s+/).filter(Boolean).length;
	return Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));
}

/** Replaces every `{{app}}` (spaces inside the braces allowed) with the product name. */
export function substituteProductName(text: string, productName: string): string {
	return text.replace(/\{\{\s*app\s*\}\}/g, () => productName);
}
