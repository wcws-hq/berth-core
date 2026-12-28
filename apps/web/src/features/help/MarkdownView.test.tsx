import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { calloutKind } from "./callouts";
import { MarkdownView } from "./MarkdownView";

const EXISTING = new Set(["apps/domains-and-https", "getting-started/concepts"]);
const hasGuide = (section: string, slug: string) => EXISTING.has(`${section}/${slug}`);

function view(body: string, section = "getting-started") {
	return render(
		<TooltipProvider>
			<MemoryRouter>
				<MarkdownView body={body} section={section} hasGuide={hasGuide} />
			</MemoryRouter>
		</TooltipProvider>,
	);
}

describe("calloutKind", () => {
	it("reads Tip, Note and Warning with or without a colon", () => {
		expect(calloutKind("Tip:")).toBe("tip");
		expect(calloutKind("note")).toBe("note");
		expect(calloutKind(" WARNING : ")).toBe("warning");
		expect(calloutKind("Example:")).toBeNull();
	});
});

describe("MarkdownView callouts", () => {
	it("turns Tip, Note and Warning blockquotes into labelled callouts", () => {
		view(
			[
				"> **Tip:** Use a short name.",
				"",
				"> **Note:** Changes apply on the next deploy.",
				"",
				"> **Warning:** This cannot be undone.",
			].join("\n"),
		);
		const tip = screen.getByRole("note", { name: "Tip" });
		expect(tip.getAttribute("data-callout")).toBe("tip");
		expect(within(tip).getByText("Use a short name.")).toBeTruthy();
		// the label is shown once, not repeated in the text
		expect(tip.textContent?.match(/Tip/g)).toHaveLength(1);
		expect(screen.getByRole("note", { name: "Note" })).toBeTruthy();
		expect(screen.getByRole("note", { name: "Warning" }).textContent).toContain(
			"This cannot be undone.",
		);
	});

	it("accepts a colon outside the bold label and keeps following paragraphs", () => {
		view("> **Warning**: Back up first.\n>\n> Then continue.");
		const warning = screen.getByRole("note", { name: "Warning" });
		expect(warning.textContent).toContain("Back up first.");
		expect(warning.textContent).toContain("Then continue.");
		expect(warning.textContent).not.toContain(": Back");
	});

	it("leaves an ordinary quote as a quote", () => {
		const { container } = view("> **Example:** not a callout");
		expect(screen.queryByRole("note")).toBeNull();
		expect(container.querySelector("blockquote")).toBeTruthy();
	});
});

describe("MarkdownView links", () => {
	it("maps relative guide links to in-app routes and keeps the anchor", () => {
		view(
			"See [Add a domain](../apps/domains-and-https.md#dns) and [concepts](./concepts.md).",
			"getting-started",
		);
		expect(screen.getByRole("link", { name: "Add a domain" }).getAttribute("href")).toBe(
			"/help/apps/domains-and-https#dns",
		);
		expect(screen.getByRole("link", { name: "concepts" }).getAttribute("href")).toBe(
			"/help/getting-started/concepts",
		);
	});

	it("shows a link to a guide that does not exist as plain text", () => {
		view("Read [the future guide](../apps/not-written-yet.md).");
		expect(screen.queryByRole("link", { name: "the future guide" })).toBeNull();
		expect(screen.getByText("the future guide")).toBeTruthy();
	});

	it("opens external links safely in a new tab and routes console paths in the app", () => {
		view("[Docs](https://example.com/docs) and [Members](/settings/members)");
		const external = screen.getByRole("link", { name: /Docs/ });
		expect(external.getAttribute("target")).toBe("_blank");
		expect(external.getAttribute("rel")).toBe("noopener noreferrer");
		expect(screen.getByRole("link", { name: "Members" }).getAttribute("href")).toBe(
			"/settings/members",
		);
	});

	it("drops unsafe link targets", () => {
		view("[click](javascript:alert(1)) and [other](data:text/html;base64,AAAA)");
		expect(screen.queryAllByRole("link")).toHaveLength(0);
	});
});

describe("MarkdownView safety", () => {
	it("never injects raw HTML", () => {
		const { container } = view(
			'Before <script>window.hacked = true</script> <img src=x onerror="window.hacked = true"> after\n\n<div class="x">raw</div>',
		);
		expect(container.querySelector("script")).toBeNull();
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("div.x")).toBeNull();
		expect((window as unknown as { hacked?: boolean }).hacked).toBeUndefined();
	});
});

describe("MarkdownView structure", () => {
	it("gives headings the ids the outline links to", () => {
		view("Intro.\n\n## What you need\n\ntext\n\n### Step one\n\n## What you need");
		const headings = screen.getAllByRole("heading");
		expect(headings.map((h) => h.id)).toEqual(["what-you-need", "step-one", "what-you-need-2"]);
	});

	it("renders a body H1 as an H2 so the page keeps one H1", () => {
		view("# Odd\n\ntext");
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(screen.getByRole("heading", { level: 2, name: /Odd/ })).toBeTruthy();
	});

	it("renders a code block with its language and a copy button, inline code as code", () => {
		const { container } = view("Run `ls -la` first.\n\n```bash\ndocker ps\n```\n");
		expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
		expect(container.textContent).toContain("bash");
		expect(container.textContent).toContain("docker ps");
		const inline = container.querySelector("p code");
		expect(inline?.textContent).toBe("ls -la");
	});

	it("renders numbered steps as an ordered list and wraps tables for scrolling", () => {
		const { container } = view(
			["1. First", "2. Second", "", "| Name | Port |", "| --- | --- |", "| web | 8080 |"].join(
				"\n",
			),
		);
		const steps = screen.getAllByRole("listitem");
		expect(steps.map((s) => s.textContent)).toEqual(["First", "Second"]);
		expect(container.querySelector("ol")).toBeTruthy();
		const table = screen.getByRole("table");
		expect(table.parentElement?.className).toContain("overflow-x-auto");
	});
});
