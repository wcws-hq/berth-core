import { describe, expect, it } from "vitest";
import {
	extractHeadings,
	extractLinks,
	guideRoute,
	parseFrontMatter,
	plainText,
	readingMinutes,
	resolveLink,
	slugifyHeading,
	stripInline,
	substituteProductName,
} from "./guide-text";

describe("parseFrontMatter", () => {
	it("reads strings, numbers, booleans and lists", () => {
		const parsed = parseFrontMatter(
			[
				"---",
				"title: Add a domain",
				"summary: Point app.example.com at your app.",
				"order: 30",
				"tags: [domain, https, dns]",
				"audience: beginner",
				"draft: false",
				"---",
				"",
				"Intro text.",
			].join("\n"),
		);
		expect(parsed.found).toBe(true);
		expect(parsed.issues).toEqual([]);
		expect(parsed.data).toEqual({
			title: "Add a domain",
			summary: "Point app.example.com at your app.",
			order: 30,
			tags: ["domain", "https", "dns"],
			audience: "beginner",
			draft: false,
		});
		expect(parsed.body).toBe("\nIntro text.");
		expect(parsed.bodyStartLine).toBe(8);
	});

	it("keeps colons inside values and strips quotes", () => {
		const parsed = parseFrontMatter(
			'---\ntitle: "Step 1: install"\nsummary: Use host:port\n---\nx',
		);
		expect(parsed.data.title).toBe("Step 1: install");
		expect(parsed.data.summary).toBe("Use host:port");
	});

	it("accepts quoted list items, empty lists and Windows line endings", () => {
		const parsed = parseFrontMatter('---\r\ntags: ["a b", c]\r\nmore: []\r\n---\r\nBody\r\n');
		expect(parsed.data.tags).toEqual(["a b", "c"]);
		expect(parsed.data.more).toEqual([]);
		expect(parsed.body).toBe("Body\n");
	});

	it("ignores a byte order mark and comment lines", () => {
		const parsed = parseFrontMatter("\uFEFF---\n# note\ntitle: A\n---\nB");
		expect(parsed.found).toBe(true);
		expect(parsed.data).toEqual({ title: "A" });
	});

	it("returns the whole text as the body when there is no front matter", () => {
		const parsed = parseFrontMatter("Just text\n---\nnot front matter");
		expect(parsed.found).toBe(false);
		expect(parsed.body).toBe("Just text\n---\nnot front matter");
		expect(parsed.bodyStartLine).toBe(0);
	});

	it("reports an unclosed block, bad lines and repeated keys without throwing", () => {
		expect(parseFrontMatter("---\ntitle: A\nBody").issues).toHaveLength(1);
		const bad = parseFrontMatter("---\ntitle: A\nthis is wrong\ntitle: B\n---\nBody");
		expect(bad.found).toBe(true);
		expect(bad.issues).toHaveLength(2);
		expect(bad.data.title).toBe("B");
	});
});

describe("headings", () => {
	it("slugifies words, accents and symbols", () => {
		expect(slugifyHeading("What you need")).toBe("what-you-need");
		expect(slugifyHeading("Caf\u00e9: set up (step 2)")).toBe("cafe-set-up-step-2");
		expect(slugifyHeading("???")).toBe("section");
	});

	it("strips inline markdown", () => {
		expect(stripInline("Use `docker ps` and **bold** and [a link](../x.md)")).toBe(
			"Use docker ps and bold and a link",
		);
	});

	it("lists headings outside code with unique ids and body line numbers", () => {
		const body = [
			"Intro",
			"",
			"## What you need",
			"```bash",
			"# not a heading",
			"```",
			"### Step",
			"## Step",
			"### Step",
		].join("\n");
		expect(extractHeadings(body)).toEqual([
			{ depth: 2, text: "What you need", id: "what-you-need", line: 3 },
			{ depth: 3, text: "Step", id: "step", line: 7 },
			{ depth: 2, text: "Step", id: "step-2", line: 8 },
			{ depth: 3, text: "Step", id: "step-3", line: 9 },
		]);
	});

	it("keeps fences open until the same marker closes them", () => {
		const body = ["````md", "```", "## inside", "```", "````", "## after"].join("\n");
		expect(extractHeadings(body).map((h) => h.text)).toEqual(["after"]);
	});

	it("sees fences indented inside list items", () => {
		const body = ["1. Run:", "   ```bash", "   # comment", "   ```", "## After"].join("\n");
		expect(extractHeadings(body).map((h) => h.text)).toEqual(["After"]);
	});
});

describe("links", () => {
	it("finds links and images outside code only", () => {
		const body = [
			"See [domains](../apps/domains-and-https.md#dns) and ![shot](x.png).",
			"Not a link: `[a](b.md)`",
			"```",
			"[c](d.md)",
			"```",
		].join("\n");
		expect(extractLinks(body)).toEqual([
			{ href: "../apps/domains-and-https.md#dns", line: 1 },
			{ href: "x.png", line: 1 },
		]);
	});

	it("resolves relative guide links against the current section", () => {
		const from = { section: "getting-started" };
		expect(resolveLink("../apps/domains-and-https.md", from)).toEqual({
			kind: "guide",
			section: "apps",
			slug: "domains-and-https",
			hash: "",
		});
		expect(resolveLink("./concepts.md#project", from)).toEqual({
			kind: "guide",
			section: "getting-started",
			slug: "concepts",
			hash: "project",
		});
		expect(resolveLink("glossary.md", from)).toMatchObject({ slug: "glossary" });
	});

	it("classifies anchors, external, console and broken links", () => {
		const from = { section: "apps" };
		expect(resolveLink("#what-you-need", from)).toEqual({ kind: "anchor", hash: "what-you-need" });
		expect(resolveLink("https://example.com/x", from)).toEqual({
			kind: "external",
			href: "https://example.com/x",
		});
		expect(resolveLink("/settings/members", from)).toEqual({
			kind: "app",
			path: "/settings/members",
		});
		for (const bad of [
			"javascript:alert(1)",
			"//evil.example.com",
			"../../x.md",
			"../apps/deep/x.md",
			"notes.txt",
			"image.png",
		]) {
			expect(resolveLink(bad, from).kind, bad).toBe("broken");
		}
	});

	it("maps a guide to its in-app route", () => {
		expect(guideRoute("apps", "databases")).toBe("/help/apps/databases");
		expect(guideRoute("apps", "databases", "backups")).toBe("/help/apps/databases#backups");
	});
});

describe("text helpers", () => {
	it("turns markdown into searchable text, keeping code", () => {
		const text = plainText(
			[
				"> **Tip:** Use a **strong** password.",
				"",
				"1. Click [Save](../x.md).",
				"2. Run:",
				"   ```bash",
				"   docker ps",
				"   ```",
				"",
				"| Name | Value |",
				"| --- | --- |",
				"| port | 8080 |",
			].join("\n"),
		);
		expect(text).toBe(
			"Tip: Use a strong password. Click Save. Run: docker ps Name Value port 8080",
		);
	});

	it("estimates reading time at 200 words per minute, at least one minute", () => {
		expect(readingMinutes("")).toBe(1);
		expect(readingMinutes("word ".repeat(200))).toBe(1);
		expect(readingMinutes("word ".repeat(201))).toBe(2);
		expect(readingMinutes("word ".repeat(1000))).toBe(5);
	});

	it("replaces every {{app}} and leaves dollar signs in the name alone", () => {
		expect(substituteProductName("{{app}} and {{ app }} again", "Acme $& Cloud")).toBe(
			"Acme $& Cloud and Acme $& Cloud again",
		);
		expect(substituteProductName("{{other}}", "X")).toBe("{{other}}");
	});
});
