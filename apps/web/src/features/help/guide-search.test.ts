import { describe, expect, it } from "vitest";
import { buildLibrary } from "./guide-library";
import { markRanges, queryTokens, searchGuides } from "./guide-search";

const doc = (slug: string, title: string, tags: string, summary: string, body: string) =>
	[
		`../../../../../docs/help/apps/${slug}.md`,
		`---\ntitle: ${title}\nsummary: ${summary}\norder: 10\ntags: [${tags}]\naudience: beginner\n---\n${body}\n`,
	] as const;

const library = buildLibrary(
	Object.fromEntries([
		doc(
			"domains",
			"Add a domain and HTTPS",
			"domain, dns",
			"Point a name at your app.",
			"Create an A record. The certificate is requested automatically.\n\n## Wildcards\nA wildcard certificate needs a DNS provider.",
		),
		doc(
			"backups",
			"Back up a database",
			"backup, restore",
			"Schedule backups to S3 storage.",
			"Pick a destination and a schedule. Restore from the Backups page.",
		),
		doc(
			"env",
			"Environment variables",
			"env, secrets",
			"Pass settings to your app.",
			"Mention the domain only in passing, in the very last sentence of this long guide about settings.",
		),
	]),
	"X",
);

const paths = (query: string) => searchGuides(library.guides, query).map((h) => h.guide.slug);

describe("queryTokens", () => {
	it("lowercases, splits on spaces and punctuation and drops duplicates", () => {
		expect(queryTokens("  Add, a DOMAIN domain ")).toEqual(["add", "a", "domain"]);
		expect(queryTokens(".env docker-compose")).toEqual([".env", "docker-compose"]);
		expect(queryTokens("   ")).toEqual([]);
	});
});

describe("searchGuides", () => {
	it("returns nothing for an empty query", () => {
		expect(paths("")).toEqual([]);
		expect(paths("   ")).toEqual([]);
	});

	it("finds guides by title, tag, summary and body", () => {
		expect(paths("https")).toEqual(["domains"]);
		expect(paths("restore")).toEqual(["backups"]);
		expect(paths("point")).toEqual(["domains"]);
		expect(paths("wildcard")).toEqual(["domains"]);
		expect(paths("destination")).toEqual(["backups"]);
	});

	it("ranks a title or tag hit above a body mention", () => {
		expect(paths("domain")).toEqual(["domains", "env"]);
	});

	it("requires every word and matches plural forms", () => {
		expect(paths("domain certificate")).toEqual(["domains"]);
		expect(paths("domain restore")).toEqual([]);
		expect(paths("secret")).toEqual(["env"]);
		expect(paths("variable")).toEqual(["env"]);
	});

	it("returns title marks and a body snippet with highlighted ranges", () => {
		const [hit] = searchGuides(library.guides, "domain");
		if (!hit) throw new Error("expected a hit");
		// "domain" starts after "Add a " in "Add a domain and HTTPS"
		expect(hit.titleMarks).toEqual([[6, 12]]);
		expect(hit.snippet).toBeNull();
		const [wild] = searchGuides(library.guides, "wildcard");
		const snippet = wild?.snippet;
		expect(snippet?.text).toContain("wildcard certificate");
		const marked = snippet?.marks.map(([s, e]) => snippet.text.slice(s, e).toLowerCase());
		expect(marked).toContain("wildcard");
	});

	it("never matches an unrelated guide through scattered letters", () => {
		expect(paths("dmn")).toEqual([]);
	});

	it("honours the limit", () => {
		expect(searchGuides(library.guides, "a", 2)).toHaveLength(2);
	});
});

describe("markRanges", () => {
	it("merges overlapping hits", () => {
		expect(markRanges("backup backups", ["backup", "backups"])).toEqual([
			[0, 6],
			[7, 14],
		]);
	});
});
