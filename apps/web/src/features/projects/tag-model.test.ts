import { MAX_TAGS_PER_PROJECT, TAG_COLORS } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	knownFilterIds,
	parseTagFilter,
	sameSelection,
	serializeTagFilter,
	sortTags,
	suggestColor,
	type TagLike,
	tagCss,
	tagNameError,
	toggleId,
} from "./tag-model";

const tag = (id: string, name: string, color: TagLike["color"] = "slate"): TagLike => ({
	id,
	name,
	color,
});

describe("tagCss", () => {
	it("maps every palette colour to design tokens only", () => {
		const seen = new Set<string>();
		for (const color of TAG_COLORS) {
			const css = tagCss(color);
			expect(css).toMatch(
				/^(var\(--[a-z-]+\)|color-mix\(in oklab, var\(--[a-z-]+\) \d+%, var\(--[a-z-]+\)\))$/,
			);
			seen.add(css);
		}
		// All nine stay distinguishable.
		expect(seen.size).toBe(TAG_COLORS.length);
	});
});

describe("sortTags", () => {
	it("sorts by name without mutating the input", () => {
		const input = [tag("t2", "web"), tag("t1", "api"), tag("t3", "Billing")];
		expect(sortTags(input).map((t) => t.name)).toEqual(["api", "Billing", "web"]);
		expect(input.map((t) => t.id)).toEqual(["t2", "t1", "t3"]);
	});
});

describe("toggleId", () => {
	it("adds and removes", () => {
		expect(toggleId(["a"], "b")).toEqual(["a", "b"]);
		expect(toggleId(["a", "b"], "a")).toEqual(["b"]);
	});
	it("refuses to grow past the maximum but always lets one go", () => {
		const full = Array.from({ length: MAX_TAGS_PER_PROJECT }, (_, i) => `t${i}`);
		expect(toggleId(full, "extra", MAX_TAGS_PER_PROJECT)).toEqual(full);
		expect(toggleId(full, "t0", MAX_TAGS_PER_PROJECT)).toHaveLength(MAX_TAGS_PER_PROJECT - 1);
	});
});

describe("tag filter in the URL", () => {
	it("round-trips and drops malformed ids and duplicates", () => {
		expect(parseTagFilter("tag_a,tag_b,tag_a")).toEqual(["tag_a", "tag_b"]);
		expect(parseTagFilter("tag_a,<script>,,tag b,tag_c")).toEqual(["tag_a", "tag_c"]);
		expect(parseTagFilter(null)).toEqual([]);
		expect(parseTagFilter("")).toEqual([]);
		expect(serializeTagFilter(["tag_a", "tag_b"])).toBe("tag_a,tag_b");
		expect(serializeTagFilter([])).toBeNull();
	});
	it("caps the number of ids at the server limit", () => {
		const raw = Array.from({ length: 30 }, (_, i) => `t${i}`).join(",");
		expect(parseTagFilter(raw)).toHaveLength(MAX_TAGS_PER_PROJECT);
	});
	it("keeps only tags that still exist", () => {
		expect(knownFilterIds(["a", "gone"], [tag("a", "api")])).toEqual(["a"]);
	});
});

describe("tagNameError", () => {
	const tags = [tag("t1", "Production"), tag("t2", "api")];
	it("accepts a fresh valid name", () => {
		expect(tagNameError("billing", tags)).toBeNull();
		expect(tagNameError("  team-x.v2  ", tags)).toBeNull();
	});
	it("rejects blank, over-long and unsupported names", () => {
		expect(tagNameError("   ", tags)).toMatch(/name/);
		expect(tagNameError("x".repeat(33), tags)).toMatch(/32/);
		expect(tagNameError("<b>", tags)).toMatch(/letters/);
		expect(tagNameError("-leading", tags)).toMatch(/letters/);
	});
	it("rejects a duplicate ignoring case, except for the tag being renamed", () => {
		expect(tagNameError("production", tags)).toMatch(/already exists/);
		expect(tagNameError("API", tags)).toMatch(/already exists/);
		expect(tagNameError("PRODUCTION", tags, "t1")).toBeNull();
	});
});

describe("suggestColor", () => {
	it("starts at the first colour and spreads over the palette", () => {
		expect(suggestColor([])).toBe(TAG_COLORS[0]);
		expect(suggestColor([tag("1", "a", "slate")])).toBe("red");
		const all = TAG_COLORS.map((c, i) => tag(`t${i}`, `n${i}`, c));
		expect(suggestColor([...all, tag("x", "again", "slate")])).toBe("red");
	});
});

describe("sameSelection", () => {
	it("ignores order and compares membership", () => {
		expect(sameSelection(["a", "b"], ["b", "a"])).toBe(true);
		expect(sameSelection(["a"], ["a", "b"])).toBe(false);
		expect(sameSelection(["a", "c"], ["a", "b"])).toBe(false);
		expect(sameSelection([], [])).toBe(true);
	});
});
