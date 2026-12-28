import { describe, expect, it } from "vitest";
import { pickActive } from "./use-scroll-spy";

const IDS = ["intro", "install", "verify", "problems"];

describe("pickActive", () => {
	it("prefers the first heading inside the reading band", () => {
		expect(pickActive(IDS, new Set(["verify", "install"]), new Set(["intro"]))).toBe("install");
	});

	it("falls back to the last heading already scrolled past", () => {
		expect(pickActive(IDS, new Set(), new Set(["intro", "install"]))).toBe("install");
	});

	it("starts on the first heading before anything is reached", () => {
		expect(pickActive(IDS, new Set(), new Set())).toBe("intro");
	});

	it("has no active heading for a guide without headings", () => {
		expect(pickActive([], new Set(), new Set())).toBeUndefined();
	});
});
