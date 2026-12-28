import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SectionHeader } from "@/ui/section-header";
import { HelpLink } from "./HelpLink";

describe("HelpLink", () => {
	it("opens the matching guide in a new tab, without needing a router", () => {
		render(<HelpLink topic="domains" />);
		const link = screen.getByRole("link", { name: "Open the Domains guide in a new tab" });
		expect(link.getAttribute("href")).toBe("/help/apps/domains-and-https");
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toContain("noopener");
	});

	it("renders nothing for a page without a guide", () => {
		const { container } = render(<HelpLink topic="overview" />);
		expect(container.firstChild).toBeNull();
	});
});

describe("SectionHeader guide link", () => {
	it("shows the guide of its own section next to the actions", () => {
		render(<SectionHeader id="backups" actions={<button type="button">Add</button>} />);
		expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();
		expect(screen.getByRole("link", { name: /Backups guide/ }).getAttribute("href")).toBe(
			"/help/apps/backups-and-restore",
		);
	});

	it("can point at another section's guide or hide the link", () => {
		const { rerender } = render(<SectionHeader id="settings" help="sso" />);
		expect(screen.getByRole("link", { name: /Single sign-on guide/ })).toBeTruthy();
		rerender(<SectionHeader id="backups" help={false} />);
		expect(screen.queryByRole("link")).toBeNull();
	});

	it("adds no empty toolbar for a section without a guide", () => {
		const { container } = render(<SectionHeader id="overview" level={1} />);
		expect(container.querySelector(".sm\\:justify-end")).toBeNull();
	});
});
