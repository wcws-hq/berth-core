import { render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DeployTimeline } from "./deploy-timeline";

// ShinyText probes a 2D canvas for colour parsing; jsdom has none and logs noise.
beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

const items = () =>
	within(screen.getByRole("list", { name: "Deployment pipeline" })).getAllByRole("listitem");

describe("DeployTimeline", () => {
	it("renders six stages as an ordered list", () => {
		render(<DeployTimeline status="queued" />);
		expect(screen.getByRole("list", { name: "Deployment pipeline" }).tagName).toBe("OL");
		expect(items()).toHaveLength(6);
	});

	it("marks only the running stage aria-current and announces states", () => {
		render(<DeployTimeline status="scanning" />);
		const lis = items();
		const current = lis.filter((li) => li.getAttribute("aria-current") === "step");
		expect(current).toHaveLength(1);
		expect(current[0]?.getAttribute("data-stage")).toBe("scan");
		expect(within(current[0] as HTMLElement).getByText("In progress")).toBeTruthy();
		expect(within(lis[0] as HTMLElement).getByText("Completed")).toBeTruthy();
		expect(within(lis[5] as HTMLElement).getByText("Pending")).toBeTruthy();
	});

	it("shows durations in mono when provided", () => {
		render(<DeployTimeline status="succeeded" durationsMs={{ build: 72_000, scan: 840 }} />);
		expect(screen.getByText("1m 12s")).toBeTruthy();
		expect(screen.getByText("840ms")).toBeTruthy();
		expect(screen.getByText("1m 12s").className).toContain("num");
		expect(items().every((li) => li.getAttribute("aria-current") === null)).toBe(true);
	});

	it("renders failed, skipped and cancelled states", () => {
		const { unmount } = render(
			<DeployTimeline status="failed" failedAt="push" skipped={["scan"]} />,
		);
		expect(within(items()[2] as HTMLElement).getByText("Failed")).toBeTruthy();
		expect(within(items()[3] as HTMLElement).getByText("Skipped")).toBeTruthy();
		unmount();
		render(<DeployTimeline status="cancelled" failedAt="build" />);
		expect(within(items()[1] as HTMLElement).getByText("Cancelled")).toBeTruthy();
	});

	it("draws the rollback arc with its label only for rolled_back", () => {
		const { unmount } = render(
			<DeployTimeline status="rolled_back" rolledBackFrom="healthcheck" orientation="horizontal" />,
		);
		expect(screen.getByText("Rolled back to previous revision")).toBeTruthy();
		expect(screen.getByTestId("rollback-arc")).toBeTruthy();
		unmount();
		render(<DeployTimeline status="failed" failedAt="scan" />);
		expect(screen.queryByText("Rolled back to previous revision")).toBeNull();
	});

	it("keeps labels accessible in compact size", () => {
		render(<DeployTimeline status="deploying" size="compact" />);
		const label = screen.getByText("Build");
		expect(label.parentElement?.className).toContain("max-lg:sr-only");
	});

	it("re-renders on status advance without losing structure", () => {
		const { rerender } = render(<DeployTimeline status="building" />);
		rerender(<DeployTimeline status="pushing" />);
		expect(
			items()
				.find((li) => li.getAttribute("aria-current") === "step")
				?.getAttribute("data-stage"),
		).toBe("push");
	});
});
