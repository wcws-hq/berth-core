import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { buildLibrary, type GuideLibrary } from "./guide-library";

const doc = (section: string, slug: string, title: string, order: number, body: string) => [
	`../../../../../docs/help/${section}/${slug}.md`,
	`---\ntitle: ${title}\nsummary: Summary of ${title}.\norder: ${order}\ntags: [${slug}]\naudience: beginner\n---\n${body}\n`,
];

const FIXTURE = Object.fromEntries([
	doc("getting-started", "welcome", "Welcome to {{app}}", 10, "Hello.\n\n## First\n\ntext"),
	doc(
		"apps",
		"domains-and-https",
		"Add a domain",
		10,
		[
			"Point a name at your app.",
			"",
			"> **Tip:** Use a subdomain.",
			"",
			"## What you need",
			"",
			"A domain name.",
			"",
			"## Steps",
			"",
			"1. Open **Domains**.",
			"2. Run `ping app.example.com`.",
			"",
			"```bash",
			"dig app.example.com",
			"```",
			"",
			"### Check it",
			"",
			"See [the welcome](../getting-started/welcome.md).",
		].join("\n"),
	),
	doc("apps", "databases", "Databases", 20, "Pick one."),
]);

const state = vi.hoisted(() => ({ library: undefined as GuideLibrary | undefined }));

vi.mock("./use-guide-library", () => ({
	useGuideLibrary: () => state.library,
}));

const { GuidePage } = await import("./GuidePage");
const { HelpLandingPage } = await import("./HelpLandingPage");
const { HelpSectionPage } = await import("./HelpSectionPage");

const useFixture = () => {
	state.library = buildLibrary(FIXTURE as Record<string, string>, "Acme Deploy");
};

const NO_DATA = {
	"metrics.overview": () => ({
		nodes: { total: 0, online: 0, offline: 0, pending: 0, revoked: 0 },
		services: { total: 0, running: 0 },
	}),
};

function renderAt(route: string) {
	return renderWithApi(
		<Routes>
			<Route path="/help" element={<HelpLandingPage />} />
			<Route path="/help/:section" element={<HelpSectionPage />} />
			<Route path="/help/:section/:slug" element={<GuidePage />} />
		</Routes>,
		NO_DATA,
		[],
		route,
	);
}

describe("Help landing page", () => {
	it("shows the three sections with their guides and the substituted product name", async () => {
		useFixture();
		renderAt("/help");
		expect(screen.getByRole("heading", { level: 1, name: "Help" })).toBeTruthy();
		const sections = screen.getByRole("region", { name: "Guide sections" });
		for (const name of ["Getting started", "Apps", "Operate"]) {
			expect(within(sections).getByRole("heading", { name })).toBeTruthy();
		}
		expect(within(sections).getByRole("link", { name: /Welcome to Acme Deploy/ })).toBeTruthy();
		// Operate has no guides yet: an honest empty line, not a crash
		expect(within(sections).getByText("These guides are on their way.")).toBeTruthy();
	});

	it("searches as you type, highlights the match and links to the guide", async () => {
		useFixture();
		const user = userEvent.setup();
		renderAt("/help");
		await user.type(screen.getByRole("searchbox", { name: "Search the guides" }), "subdomain");
		const results = await screen.findByRole("region", { name: "Search results" });
		const link = within(results).getByRole("link", { name: /Add a domain/ });
		expect(link.getAttribute("href")).toBe("/help/apps/domains-and-https");
		expect(link.querySelector("mark")?.textContent).toBe("subdomain");
	});

	it("says so when nothing matches, and Escape clears the search", async () => {
		useFixture();
		const user = userEvent.setup();
		renderAt("/help?q=zzzz");
		expect(await screen.findByText(/No guide matches "zzzz"/)).toBeTruthy();
		const box = screen.getByRole("searchbox", { name: "Search the guides" });
		await user.type(box, "{Escape}");
		expect(await screen.findByRole("region", { name: "Guide sections" })).toBeTruthy();
	});

	it("shows an empty state when no guides are installed", () => {
		state.library = buildLibrary({}, "Acme Deploy");
		renderAt("/help");
		expect(screen.getByText("No guides are installed yet")).toBeTruthy();
	});
});

describe("Guide page", () => {
	it("renders the article with its metadata, callout, steps, outline and neighbours", () => {
		useFixture();
		renderAt("/help/apps/domains-and-https");
		expect(screen.getByRole("heading", { level: 1, name: "Add a domain" })).toBeTruthy();
		expect(screen.getByText("Summary of Add a domain.")).toBeTruthy();
		expect(screen.getByText(/min read/)).toBeTruthy();
		expect(screen.getByRole("note", { name: "Tip" })).toBeTruthy();

		const outline = screen.getAllByRole("navigation", { name: "On this page" })[0] as HTMLElement;
		expect(
			within(outline)
				.getAllByRole("link")
				.map((a) => a.textContent),
		).toEqual(["What you need", "Steps", "Check it"]);

		const pager = screen.getByRole("navigation", { name: "Previous and next guide" });
		expect(within(pager).getByRole("link", { name: /Welcome to Acme Deploy/ })).toBeTruthy();
		expect(
			within(pager)
				.getByRole("link", { name: /Databases/ })
				.getAttribute("href"),
		).toBe("/help/apps/databases");
		// the in-text link to another guide became an in-app route
		expect(screen.getByRole("link", { name: "the welcome" }).getAttribute("href")).toBe(
			"/help/getting-started/welcome",
		);
	});

	it("lists the guides of every section in the left navigation", () => {
		useFixture();
		renderAt("/help/apps/databases");
		const nav = screen.getAllByRole("navigation", { name: "Guides" })[0] as HTMLElement;
		expect(
			within(nav)
				.getAllByRole("link")
				.map((a) => a.textContent),
		).toEqual(["Welcome to Acme Deploy", "Add a domain", "Databases"]);
		const current = within(nav).getByRole("link", { name: "Databases" });
		expect(current.getAttribute("aria-current")).toBe("page");
	});

	it("shows a friendly state for a guide that does not exist", () => {
		useFixture();
		renderAt("/help/apps/not-written");
		expect(screen.getByText("That guide is not here")).toBeTruthy();
		expect(screen.getByRole("link", { name: "Back to Help" })).toBeTruthy();
	});
});

describe("Section page", () => {
	it("lists the guides of one section in order", () => {
		useFixture();
		renderAt("/help/apps");
		const items = screen.getAllByRole("listitem");
		expect(items.map((li) => li.textContent)).toEqual([
			expect.stringContaining("Add a domain"),
			expect.stringContaining("Databases"),
		]);
	});

	it("shows an empty state for a section without guides", () => {
		useFixture();
		renderAt("/help/operate");
		expect(screen.getByText("No guides in this section yet")).toBeTruthy();
	});

	it("rejects an unknown section", () => {
		useFixture();
		renderAt("/help/nope");
		expect(screen.getByText("There is no such section")).toBeTruthy();
	});
});
