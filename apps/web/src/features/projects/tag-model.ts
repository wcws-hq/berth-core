import { MAX_TAGS_PER_PROJECT, TAG_COLORS, type TagColor, TagNameSchema } from "@wcws/shared";

export interface TagLike {
	id: string;
	name: string;
	color: TagColor;
}

/**
 * The fixed palette expressed in the design tokens. The stored value is only ever a palette name, so a
 * tag cannot carry arbitrary CSS. The tokens carry six hues; the other three are blends of two of them
 * so all nine stay tellable apart on the OLED canvas.
 */
const TAG_CSS: Record<TagColor, string> = {
	slate: "var(--text-muted)",
	red: "var(--danger)",
	orange: "color-mix(in oklab, var(--warn) 55%, var(--danger))",
	amber: "var(--warn)",
	green: "var(--success)",
	teal: "var(--accent)",
	blue: "var(--info)",
	violet: "color-mix(in oklab, var(--info) 55%, var(--danger))",
	pink: "color-mix(in oklab, var(--danger) 55%, var(--text))",
};

export const tagCss = (color: TagColor): string => TAG_CSS[color];

const byName = (a: TagLike, b: TagLike) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

export const sortTags = <T extends TagLike>(tags: readonly T[]): T[] => [...tags].sort(byName);

/** Adds the id when absent and there is room, removes it when present. Never exceeds `max`. */
export function toggleId(
	ids: readonly string[],
	id: string,
	max = Number.POSITIVE_INFINITY,
): string[] {
	if (ids.includes(id)) return ids.filter((x) => x !== id);
	return ids.length >= max ? [...ids] : [...ids, id];
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The tag filter lives in the URL as `tags=id1,id2`. Anything malformed is dropped, the rest is capped. */
export function parseTagFilter(raw: string | null): string[] {
	if (!raw) return [];
	const ids = raw.split(",").filter((id) => ID_RE.test(id));
	return [...new Set(ids)].slice(0, MAX_TAGS_PER_PROJECT);
}

export const serializeTagFilter = (ids: readonly string[]): string | null =>
	ids.length === 0 ? null : ids.join(",");

/** A filter id whose tag no longer exists must not hide every project: keep only known ids once tags are loaded. */
export const knownFilterIds = (ids: readonly string[], tags: readonly TagLike[]): string[] =>
	ids.filter((id) => tags.some((t) => t.id === id));

/** Client-side mirror of the server rules, so the form says what is wrong before a round trip. */
export function tagNameError(
	name: string,
	tags: readonly TagLike[],
	exceptId?: string,
): string | null {
	const trimmed = name.trim();
	if (trimmed === "") return "Give the tag a name.";
	const parsed = TagNameSchema.safeParse(trimmed);
	if (!parsed.success) {
		return trimmed.length > 32
			? "Use at most 32 characters."
			: "Start with a letter or digit; then letters, digits, space, dot, dash and underscore.";
	}
	const clash = tags.find(
		(t) => t.id !== exceptId && t.name.toLowerCase() === trimmed.toLowerCase(),
	);
	return clash ? `A tag named ${clash.name} already exists.` : null;
}

/** The palette colour used least so far, so new tags spread over the palette. */
export function suggestColor(tags: readonly TagLike[]): TagColor {
	const used = new Map<TagColor, number>(TAG_COLORS.map((c) => [c, 0]));
	for (const t of tags) used.set(t.color, (used.get(t.color) ?? 0) + 1);
	let best: TagColor = TAG_COLORS[0];
	for (const c of TAG_COLORS) if ((used.get(c) ?? 0) < (used.get(best) ?? 0)) best = c;
	return best;
}

/** Whether the selection differs from what the project has, ignoring order. */
export function sameSelection(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id) => b.includes(id));
}
