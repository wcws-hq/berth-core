import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { revealScrollLeft, scrollEdges } from "./scroll-fade";
import { countBadgeText, SectionTabList } from "./section-tabs";
import { Tabs, TabsContent } from "./tabs";

describe("countBadgeText", () => {
	it("hides empty counts and caps large ones", () => {
		expect(countBadgeText(0)).toBeNull();
		expect(countBadgeText(-3)).toBeNull();
		expect(countBadgeText(7)).toBe("7");
		expect(countBadgeText(99)).toBe("99");
		expect(countBadgeText(100)).toBe("99+");
	});
});

describe("scrollEdges", () => {
	it("flags only the edge that has hidden content", () => {
		expect(scrollEdges({ scrollLeft: 0, clientWidth: 300, scrollWidth: 300 })).toEqual({
			start: false,
			end: false,
		});
		expect(scrollEdges({ scrollLeft: 0, clientWidth: 300, scrollWidth: 800 })).toEqual({
			start: false,
			end: true,
		});
		expect(scrollEdges({ scrollLeft: 250, clientWidth: 300, scrollWidth: 800 })).toEqual({
			start: true,
			end: true,
		});
		expect(scrollEdges({ scrollLeft: 500, clientWidth: 300, scrollWidth: 800 })).toEqual({
			start: true,
			end: false,
		});
	});

	it("ignores sub-pixel rounding at the ends", () => {
		expect(scrollEdges({ scrollLeft: 1, clientWidth: 300, scrollWidth: 301.5 })).toEqual({
			start: false,
			end: false,
		});
	});
});

describe("revealScrollLeft", () => {
	const view = { scrollLeft: 100, clientWidth: 300 };
	it("leaves a visible element alone", () => {
		expect(revealScrollLeft(view, 180, 300)).toBeNull();
	});
	it("scrolls back to an element hidden on the left, with padding", () => {
		expect(revealScrollLeft(view, 90, 170)).toBe(50);
		expect(revealScrollLeft(view, 10, 60)).toBe(0);
	});
	it("scrolls forward to an element hidden on the right, with padding", () => {
		expect(revealScrollLeft(view, 350, 450)).toBe(190);
	});
});

function Harness({ onChange }: { onChange?: (id: string) => void }) {
	return (
		<Tabs defaultValue="overview" {...(onChange ? { onValueChange: onChange } : {})}>
			<SectionTabList
				label="Service sections"
				items={[
					{ id: "overview" },
					{ id: "domains", badge: { kind: "count", value: 3, label: "domains" } },
					{ id: "deployments", badge: { kind: "live", label: "Deployment in progress" } },
					{ id: "environment", badge: { kind: "count", value: 0, label: "entries" } },
				]}
			/>
			<TabsContent value="overview">overview panel</TabsContent>
			<TabsContent value="domains">domains panel</TabsContent>
		</Tabs>
	);
}

describe("SectionTabList", () => {
	it("renders each section's label from the map and marks the selected tab", () => {
		render(<Harness />);
		const tabs = screen.getAllByRole("tab");
		// the badge is a flex sibling of the label, so text content has no space between them
		expect(tabs.map((t) => t.textContent)).toEqual([
			"Overview",
			"Domains3 domains",
			"DeploymentsDeployment in progress",
			"Environment",
		]);
		expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe(
			"true",
		);
		expect(screen.getByRole("tablist", { name: "Service sections" })).toBeTruthy();
	});

	it("gives every tab the tone of its section", () => {
		render(<Harness />);
		expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("data-tone")).toBe(
			"overview",
		);
		expect(screen.getByRole("tab", { name: /Domains/ }).getAttribute("data-tone")).toBe("network");
		expect(screen.getByRole("tab", { name: /Deployments/ }).getAttribute("data-tone")).toBe(
			"release",
		);
	});

	it("switches the panel from the keyboard", async () => {
		const user = userEvent.setup();
		const changes: string[] = [];
		render(<Harness onChange={(id) => changes.push(id)} />);
		screen.getByRole("tab", { name: "Overview" }).focus();
		await user.keyboard("{ArrowRight}");
		expect(changes).toEqual(["domains"]);
		expect(screen.getByText("domains panel")).toBeTruthy();
	});
});
