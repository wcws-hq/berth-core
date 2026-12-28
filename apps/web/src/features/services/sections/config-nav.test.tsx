import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { FieldIssue } from "../issues";
import { ConfigSidebar, ConfigStrip } from "./ConfigNav";
import { issueCountsBySection } from "./registry";
import { pickActiveSection } from "./use-active-section";

const issue = (path: string, severity: FieldIssue["severity"]): FieldIssue => ({
	path,
	message: `${severity} at ${path}`,
	severity,
	origin: "form",
});

describe("issueCountsBySection", () => {
	it("routes issues to the section that owns the path and counts by severity", () => {
		const counts = issueCountsBySection({
			"ports.0.container": [issue("ports.0.container", "error")],
			"ports.1.publish.hostPort": [issue("ports.1.publish.hostPort", "warn")],
			"env.0.key": [issue("env.0.key", "error"), issue("env.0.key", "warn")],
			"": [issue("", "error")],
		});
		expect(counts.ports).toEqual({ errors: 1, warnings: 0 });
		expect(counts.publishedPorts).toEqual({ errors: 0, warnings: 1 });
		expect(counts.environment).toEqual({ errors: 1, warnings: 1 });
		expect(Object.keys(counts).sort()).toEqual(["environment", "ports", "publishedPorts"]);
	});
});

describe("pickActiveSection", () => {
	const order = ["source", "placement", "ports"] as const;
	it("takes the first visible section in page order", () => {
		expect(pickActiveSection(order, new Set(["ports", "placement"]))).toBe("placement");
	});
	it("returns null when nothing is in the reading band", () => {
		expect(pickActiveSection(order, new Set())).toBeNull();
	});
});

describe("ConfigSidebar", () => {
	const counts = { ports: { errors: 2, warnings: 0 }, security: { errors: 0, warnings: 1 } };

	it("groups the sections under their labels, in order", () => {
		render(<ConfigSidebar active="source" counts={{}} onSelect={() => {}} />);
		const nav = screen.getByRole("navigation", { name: "Configuration sections" });
		const labels = [...nav.querySelectorAll("p")].map((p) => p.textContent);
		expect(labels).toEqual(["Build and run", "Networking", "Runtime", "Safety", "Advanced"]);
		const items = within(nav)
			.getAllByRole("button")
			.map((b) => b.textContent);
		expect(items).toEqual([
			"Source",
			"Placement",
			"Config files",
			"Ports",
			"Published ports",
			"Domains",
			"Redirects",
			"Basic auth",
			"Environment",
			"Resources",
			"Volumes",
			"Health",
			"Strategy",
			"Scaling",
			"Security",
			"Advanced",
		]);
	});

	it("marks the active section and shows issue dots with accessible text", () => {
		render(<ConfigSidebar active="ports" counts={counts} onSelect={() => {}} />);
		const ports = screen.getByRole("button", { name: /Ports/ });
		expect(ports.getAttribute("aria-current")).toBe("location");
		expect(screen.getByRole("button", { name: "Source" }).getAttribute("aria-current")).toBeNull();
		expect(
			within(screen.getByRole("button", { name: /^Ports/ }))
				.getByRole("img")
				.getAttribute("aria-label"),
		).toBe("2 to fix");
		expect(
			within(screen.getByRole("button", { name: /Security/ }))
				.getByRole("img")
				.getAttribute("aria-label"),
		).toBe("1 to review");
	});

	it("reports the chosen section", async () => {
		const onSelect = vi.fn();
		render(<ConfigSidebar active="source" counts={{}} onSelect={onSelect} />);
		await userEvent.setup().click(screen.getByRole("button", { name: "Health" }));
		expect(onSelect).toHaveBeenCalledWith("health");
	});
});

describe("ConfigStrip", () => {
	it("offers the same sections as one row for narrow screens", () => {
		render(<ConfigStrip active="volumes" counts={{}} onSelect={() => {}} />);
		const nav = screen.getByRole("navigation", { name: "Configuration sections" });
		expect(within(nav).getAllByRole("button")).toHaveLength(16);
		expect(within(nav).getByRole("button", { name: "Volumes" }).getAttribute("aria-current")).toBe(
			"location",
		);
	});
});
