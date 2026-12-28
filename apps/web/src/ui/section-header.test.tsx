import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SectionHeader } from "./section-header";
import { SECTION_META } from "./section-map";

describe("SectionHeader", () => {
	it("takes title, description and tone from the section map", () => {
		const { container } = render(<SectionHeader id="domains" />);
		expect(screen.getByRole("heading", { name: "Domains" })).toBeTruthy();
		expect(screen.getByText(SECTION_META.domains.description)).toBeTruthy();
		expect(container.querySelector("header")?.getAttribute("data-tone")).toBe("network");
	});

	it("lets a section override the title and hide the description", () => {
		render(<SectionHeader id="health" title="Health check" description={null} />);
		expect(screen.getByRole("heading", { name: "Health check" })).toBeTruthy();
		expect(screen.queryByText(SECTION_META.health.description)).toBeNull();
	});

	it("renders actions beside the title", () => {
		render(<SectionHeader id="schedules" actions={<button type="button">New schedule</button>} />);
		expect(screen.getByRole("button", { name: "New schedule" })).toBeTruthy();
	});

	it("renders the page title as an h1 at level 1", () => {
		render(<SectionHeader id="projects" level={1} />);
		expect(screen.getByRole("heading", { level: 1, name: "Projects" })).toBeTruthy();
	});
});
