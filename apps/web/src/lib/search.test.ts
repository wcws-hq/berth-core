import { describe, expect, it } from "vitest";
import { matchText, rankItems } from "./search";

describe("matchText", () => {
	it("matches everything on an empty query", () => {
		expect(matchText("  ", "Projects")).toEqual({ score: 0, indices: [] });
	});

	it("is case insensitive and reports highlight indices", () => {
		expect(matchText("PROJ", "Projects")?.indices).toEqual([0, 1, 2, 3]);
	});

	it("requires every token to match", () => {
		expect(matchText("audit log", "Audit log")).not.toBeNull();
		expect(matchText("audit nodes", "Audit log")).toBeNull();
	});

	it("falls back to subsequence matching, scored below a substring hit", () => {
		const fuzzy = matchText("dpl", "Deployments");
		const exact = matchText("dep", "Deployments");
		expect(fuzzy).not.toBeNull();
		expect(exact).not.toBeNull();
		expect((exact?.score ?? 0) > (fuzzy?.score ?? 0)).toBe(true);
	});

	it("rejects subsequence hits whose letters are scattered across the text", () => {
		expect(matchText("dep", "Databases and Backups")).toBeNull();
	});

	it("rejects characters that are not present in order", () => {
		expect(matchText("xz", "Servers")).toBeNull();
		expect(matchText("sv", "vs")).toBeNull();
	});
});

describe("rankItems", () => {
	const items = [
		{ id: "a", label: "Audit log", keywords: ["history", "events"] },
		{ id: "b", label: "Deployments", keywords: ["releases", "rollouts"] },
		{ id: "c", label: "Backups", keywords: ["restore", "audit trail"] },
	];
	const texts = (i: (typeof items)[number]) => [i.label, ...i.keywords];

	it("keeps original order for an empty query", () => {
		expect(rankItems(items, "", texts).map((r) => r.item.id)).toEqual(["a", "b", "c"]);
	});

	it("ranks label matches above keyword-only matches", () => {
		expect(rankItems(items, "audit", texts).map((r) => r.item.id)).toEqual(["a", "c"]);
	});

	it("finds items by keyword and drops non-matches", () => {
		expect(rankItems(items, "rollouts", texts).map((r) => r.item.id)).toEqual(["b"]);
		expect(rankItems(items, "kubernetes", texts)).toEqual([]);
	});

	it("only highlights the primary text", () => {
		const [hit] = rankItems(items, "rollouts", texts);
		expect(hit?.indices).toEqual([]);
		const [label] = rankItems(items, "dep", texts);
		expect(label?.indices).toEqual([0, 1, 2]);
	});
});
