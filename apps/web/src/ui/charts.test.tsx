import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AreaChart, resolveTone } from "./area-chart";
import { Sparkline } from "./sparkline";
import { Stat } from "./stat";

describe("Sparkline", () => {
	it("renders a dashed flat line for empty data", () => {
		const { container } = render(<Sparkline data={[]} width={80} />);
		expect(screen.getByRole("img", { name: "No trend data" })).toBeTruthy();
		expect(container.querySelector("line")?.getAttribute("stroke-dasharray")).toBe("3 3");
	});

	it("labels the latest value for single-point data", () => {
		render(<Sparkline data={[42]} width={80} />);
		expect(screen.getByRole("img", { name: "Trend, latest value 42" })).toBeTruthy();
	});

	it("uses a custom aria label", () => {
		render(<Sparkline data={[1, 2, 3]} width={80} ariaLabel="CPU, last hour" />);
		expect(screen.getByRole("img", { name: "CPU, last hour" })).toBeTruthy();
	});
});

describe("AreaChart", () => {
	const series = [
		{ key: "requests", label: "Requests" },
		{ key: "errors", label: "Errors", tone: "danger" as const },
	];

	it("shows the empty state with a custom label", () => {
		render(<AreaChart data={[]} xKey="t" series={series} emptyLabel="No requests yet" />);
		expect(screen.getByText("No requests yet")).toBeTruthy();
	});

	it("shows a busy skeleton instead of the chart while loading", () => {
		render(<AreaChart data={[{ t: "10:00", requests: 1 }]} xKey="t" series={series} loading />);
		expect(screen.getByRole("status", { name: "Loading chart" }).getAttribute("aria-busy")).toBe(
			"true",
		);
		expect(screen.queryByText("Requests")).toBeNull();
	});

	it("renders the legend above the chart", () => {
		render(<AreaChart data={[{ t: "10:00", requests: 1, errors: 0 }]} xKey="t" series={series} />);
		expect(screen.getByText("Requests")).toBeTruthy();
		expect(screen.getByText("Errors")).toBeTruthy();
	});

	it("cycles palette tones for series without one", () => {
		expect(resolveTone({ key: "a", label: "A" }, 0)).toBe("accent");
		expect(resolveTone({ key: "a", label: "A" }, 5)).toBe("accent");
		expect(resolveTone({ key: "a", label: "A", tone: "warn" }, 0)).toBe("warn");
	});
});

describe("Stat", () => {
	it("renders string values as-is with unit, hint and delta", () => {
		render(
			<Stat
				label="Uptime"
				value="42d 6h"
				unit="up"
				hint="since last restart"
				delta={{ value: -3, goodWhen: "down" }}
			/>,
		);
		expect(screen.getByText("Uptime")).toBeTruthy();
		expect(screen.getByText("42d 6h")).toBeTruthy();
		expect(screen.getByText("since last restart")).toBeTruthy();
		expect(screen.getByText("Down")).toBeTruthy();
		expect(screen.getByText("3%").className).toContain("text-success");
	});

	it("exposes numeric values to assistive tech", () => {
		render(<Stat label="Deployments" value={1284} />);
		expect(screen.getAllByText("1,284").length).toBeGreaterThan(0);
	});

	it("renders a skeleton while loading", () => {
		render(<Stat label="Deployments" value={1284} loading />);
		expect(screen.queryByText("Deployments")).toBeNull();
	});
});
