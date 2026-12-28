import { describe, expect, it } from "vitest";
import { relativeTime, slugify, sourceLabel } from "./format";

const NOW = Date.parse("2026-11-14T12:00:00Z");

describe("relativeTime", () => {
	it("buckets by age", () => {
		expect(relativeTime("2026-11-14T11:59:40Z", NOW)).toBe("just now");
		expect(relativeTime("2026-11-14T11:30:00Z", NOW)).toBe("30m ago");
		expect(relativeTime("2026-11-14T07:00:00Z", NOW)).toBe("5h ago");
		expect(relativeTime("2026-11-09T12:00:00Z", NOW)).toBe("5d ago");
		expect(relativeTime("2026-08-01T12:00:00Z", NOW)).toBe("1 Aug 2026");
	});
	it("copes with future and invalid input", () => {
		expect(relativeTime("2026-11-14T12:05:00Z", NOW)).toBe("just now");
		expect(relativeTime("nope", NOW)).toBe("unknown");
	});
});

describe("slugify", () => {
	it("produces a slug the API accepts", () => {
		expect(slugify("Storefront API")).toBe("storefront-api");
		expect(slugify("  Crème brûlée -- v2!  ")).toBe("creme-brulee-v2");
		expect(slugify("---")).toBe("");
		const long = slugify(`${"a".repeat(30)} ${"b".repeat(30)}`);
		expect(long.length).toBeLessThanOrEqual(48);
		expect(long.endsWith("-")).toBe(false);
	});
});

describe("sourceLabel", () => {
	it("shows the image or the repo at its ref", () => {
		expect(sourceLabel({ type: "image", image: "nginx:1.27" })).toBe("nginx:1.27");
		expect(
			sourceLabel({ type: "git", repoUrl: "https://github.com/acme/web.git", ref: "main" }),
		).toBe("github.com/acme/web@main");
	});
});
