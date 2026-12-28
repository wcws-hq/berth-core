import { describe, expect, it } from "vitest";
import { SECTION_META, type SectionKey } from "@/ui/section-map";
import { isHelpSectionId } from "./guide-library";
import { HELP_LINKS, helpRouteFor, POPULAR_GUIDES } from "./help-links";
import { libraryFor } from "./use-guide-library";

const library = libraryFor("Test Product");

function missing(paths: Iterable<string>): string[] {
	return [...paths].filter((path) => {
		const [section = "", slug = ""] = path.split("/");
		return !isHelpSectionId(section) || library.find(section, slug) === undefined;
	});
}

describe("help-links", () => {
	it("only points to guides that exist under docs/help", () => {
		expect(missing(Object.values(HELP_LINKS))).toEqual([]);
	});

	it("only lists popular guides that exist", () => {
		expect(missing(POPULAR_GUIDES)).toEqual([]);
	});

	it("is keyed by sections the console knows", () => {
		for (const key of Object.keys(HELP_LINKS)) expect(SECTION_META, key).toHaveProperty(key);
	});

	it("covers the main pages of the console", () => {
		const main: SectionKey[] = [
			"projects",
			"domains",
			"servers",
			"backups",
			"notifications",
			"sso",
			"updates",
			"uptime",
			"dnsProviders",
			"certificates",
			"scaling",
			"strategy",
			"environment",
			"health",
			"volumes",
			"configFiles",
		];
		for (const key of main) expect(HELP_LINKS[key], key).toBeDefined();
	});

	it("turns a topic into an in-app route", () => {
		expect(helpRouteFor("domains")).toBe("/help/apps/domains-and-https");
		expect(helpRouteFor("overview")).toBeUndefined();
	});
});
