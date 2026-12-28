import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LogEventList } from "./LogEventList";
import type { LogEvent } from "./log-events";
import { highlightEvents } from "./log-events";

const originals = new Map<string, PropertyDescriptor | undefined>();

function stub(name: string, value: number) {
	originals.set(name, Object.getOwnPropertyDescriptor(Element.prototype, name));
	Object.defineProperty(Element.prototype, name, { configurable: true, get: () => value });
}

// jsdom has no layout: give the scroll area a height and every row a height, so the virtualizer can tell what is on screen.
beforeEach(() => {
	stub("clientHeight", 400);
	stub("clientWidth", 800);
	stub("offsetHeight", 28);
	stub("offsetWidth", 800);
	stub("scrollHeight", 140_000);
});

afterEach(() => {
	for (const [name, desc] of originals) {
		if (desc) Object.defineProperty(Element.prototype, name, desc);
		else Reflect.deleteProperty(Element.prototype, name);
	}
	originals.clear();
});

const events = (count: number): LogEvent[] =>
	Array.from({ length: count }, (_, i) => ({
		id: i + 1,
		time: Date.parse("2026-11-16T17:18:13Z") + i * 1000,
		level: i % 50 === 0 ? "error" : "info",
		stream: "stdout",
		text: `message ${i}`,
	}));

const props = {
	raw: false,
	highlights: highlightEvents([], ""),
	following: false,
	onFollowingChange: () => undefined,
	loading: false,
	emptyLabel: "Nothing here",
	label: "Container logs",
} as const;

describe("LogEventList", () => {
	// Windowing is checked at 1,500 events: from about 2,000 rows up, jsdom (which has no layout and no resize
	// observer) sends the virtualizer's re-measure into a loop that a real page does not have. The limit of 5,000
	// is covered by the buffer test in log-events.test.ts.
	it("renders a window of the rows, not all of them", () => {
		const { container } = render(<LogEventList {...props} events={events(1500)} />);
		const rows = container.querySelectorAll("[data-index]");
		expect(rows.length).toBeGreaterThan(0);
		// jsdom has no layout, so the window is wider than on a real page; it is still not every row.
		expect(rows.length).toBeLessThan(1500);
	});

	it("draws a level pill, a time and the message as text", () => {
		render(<LogEventList {...props} events={events(3)} />);
		expect(screen.getAllByText("error")).toHaveLength(1);
		expect(screen.getAllByText("info")).toHaveLength(2);
		expect(document.querySelectorAll("time")).toHaveLength(3);
	});

	it("shows plain text without pills or times in raw mode", () => {
		render(<LogEventList {...props} raw events={events(3)} />);
		expect(screen.queryByText("error")).toBeNull();
		expect(document.querySelectorAll("time")).toHaveLength(0);
		expect(screen.getByText("message 1")).toBeTruthy();
	});

	it("never turns log text into markup", () => {
		const hostile: LogEvent = {
			id: 1,
			time: 0,
			level: "info",
			stream: "stdout",
			text: '<img src=x onerror="alert(1)"><script>alert(2)</script>',
		};
		const { container } = render(<LogEventList {...props} events={[hostile]} />);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("script")).toBeNull();
		expect(container.textContent).toContain("<script>alert(2)</script>");
	});

	it("turns colour codes into coloured spans and marks the search matches", () => {
		const coloured: LogEvent = {
			id: 1,
			time: 0,
			level: "error",
			stream: "stdout",
			text: "\u001b[31mdatabase\u001b[0m down",
		};
		const { container } = render(
			<LogEventList
				{...props}
				events={[coloured]}
				highlights={highlightEvents([coloured], "base")}
			/>,
		);
		expect(container.textContent).not.toContain("\u001b");
		expect(container.querySelectorAll("mark")).toHaveLength(1);
		expect(container.querySelector("mark")?.textContent).toBe("base");
	});

	it("says there is nothing to show, or that it is still connecting", () => {
		const { rerender } = render(<LogEventList {...props} events={[]} />);
		expect(screen.getByText("Nothing here")).toBeTruthy();
		rerender(<LogEventList {...props} events={[]} loading />);
		expect(screen.getByRole("status", { name: "Loading logs" })).toBeTruthy();
	});

	it("offers a way back to the newest line once you scroll away", () => {
		render(<LogEventList {...props} events={events(10)} following={false} />);
		expect(screen.getByRole("button", { name: /Jump to latest/ })).toBeTruthy();
	});

	it("does not offer it while following", () => {
		render(<LogEventList {...props} events={events(10)} following />);
		expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
	});
});
