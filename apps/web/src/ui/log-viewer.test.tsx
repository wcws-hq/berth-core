import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type LogLine, LogViewer } from "./log-viewer";

const ESC = "\u001b";
const VIEWPORT_HEIGHT = 400;

const scrollTo = vi.fn();
const originals = new Map<string, PropertyDescriptor | undefined>();

function stub(name: string, value: number) {
	originals.set(name, Object.getOwnPropertyDescriptor(Element.prototype, name));
	Object.defineProperty(Element.prototype, name, { configurable: true, get: () => value });
}

// jsdom has no layout, so the virtualizer needs a viewport to decide which rows exist.
beforeEach(() => {
	stub("clientHeight", VIEWPORT_HEIGHT);
	stub("clientWidth", 800);
	stub("scrollHeight", 100_000);
	scrollTo.mockClear();
	Element.prototype.scrollTo = scrollTo;
});

afterEach(() => {
	for (const [name, desc] of originals) {
		if (desc) Object.defineProperty(Element.prototype, name, desc);
		else Reflect.deleteProperty(Element.prototype, name);
	}
	originals.clear();
});

function makeLines(count: number, from = 0): LogLine[] {
	return Array.from({ length: count }, (_, i) => ({
		id: from + i,
		text: `line ${from + i} message`,
	}));
}

function rows(container: HTMLElement) {
	return container.querySelectorAll("[data-index]");
}

function Harness() {
	const [following, setFollowing] = useState(false);
	const [count, setCount] = useState(20);
	return (
		<>
			<button type="button" onClick={() => setCount((c) => c + 5)}>
				append
			</button>
			<LogViewer lines={makeLines(count)} following={following} onFollowingChange={setFollowing} />
		</>
	);
}

describe("LogViewer rendering", () => {
	it("exposes a non-live log region with an accessible name", () => {
		render(<LogViewer lines={makeLines(5)} label="Build log" />);
		const log = screen.getByRole("log", { name: "Build log" });
		expect(log.getAttribute("aria-live")).toBe("off");
	});

	it("virtualises: only a window of a very large log is in the DOM", () => {
		const { container } = render(<LogViewer lines={makeLines(50_000)} />);
		const count = rows(container).length;
		expect(count).toBeGreaterThan(10);
		expect(count).toBeLessThan(200);
		expect(screen.getByText("50,000 lines")).toBeTruthy();
	});

	it("renders every row of a short log with 1-based line numbers excluded from selection", () => {
		const { container } = render(<LogViewer lines={makeLines(3)} following={false} />);
		expect(rows(container)).toHaveLength(3);
		const first = rows(container)[0] as HTMLElement;
		const gutter = first.querySelector("[aria-hidden]") as HTMLElement;
		expect(gutter.textContent).toBe("1");
		expect(gutter.className).toContain("select-none");
		expect(within(first).getByText("line 0 message")).toBeTruthy();
	});

	it("tints stderr, styles system lines, and renders ANSI colours as inline style", () => {
		const lines: LogLine[] = [
			{ id: 1, stream: "stderr", text: "boom" },
			{ id: 2, stream: "system", text: "container started" },
			{ id: 3, text: `${ESC}[32mgreen${ESC}[0m plain` },
		];
		const { container } = render(<LogViewer lines={lines} following={false} />);
		const [err, sys, ansi] = Array.from(rows(container)) as HTMLElement[];
		expect(err?.firstElementChild?.className).toContain("text-danger");
		expect(sys?.firstElementChild?.className).toContain("italic");
		const green = within(ansi as HTMLElement).getByText("green");
		expect(green.style.color).not.toBe("");
		expect(container.textContent).not.toContain(ESC);
	});

	it("shows HH:MM:SS.mmm timestamps only when enabled", () => {
		const ts = new Date(2026, 4, 3, 9, 8, 7, 45);
		const lines: LogLine[] = [{ id: 1, ts, text: "hello" }];
		const { rerender } = render(<LogViewer lines={lines} following={false} />);
		expect(screen.getByText("09:08:07.045")).toBeTruthy();
		rerender(<LogViewer lines={lines} following={false} showTimestamps={false} />);
		expect(screen.queryByText("09:08:07.045")).toBeNull();
	});

	it("renders a skeleton while loading with no lines, and the empty label otherwise", () => {
		const { rerender } = render(<LogViewer lines={[]} loading />);
		expect(screen.getByRole("status", { name: "Loading logs" })).toBeTruthy();
		rerender(<LogViewer lines={[]} emptyLabel="Nothing yet" />);
		expect(screen.getByText("Nothing yet")).toBeTruthy();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("toggles wrapping through the toolbar", async () => {
		const user = userEvent.setup();
		const { container } = render(<LogViewer lines={makeLines(2)} following={false} />);
		const toggle = screen.getByRole("button", { name: "Wrap" });
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		expect(container.querySelector(".whitespace-pre-wrap")).toBeNull();
		await user.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector(".whitespace-pre-wrap")).not.toBeNull();
	});
});

describe("LogViewer search", () => {
	const lines: LogLine[] = [
		{ id: 0, text: "starting" },
		{ id: 1, text: "Error: first" },
		{ id: 2, text: "ok" },
		{ id: 3, text: `${ESC}[31merror${ESC}[0m: second ERROR` },
		{ id: 4, text: "done" },
	];

	it("counts case-insensitive matches over stripped text and highlights them", async () => {
		const user = userEvent.setup();
		const { container } = render(<LogViewer lines={lines} following={false} />);
		await user.type(screen.getByRole("searchbox", { name: "Search logs" }), "error");
		expect(screen.getByText("1 of 3")).toBeTruthy();
		const marks = container.querySelectorAll("mark");
		expect(marks).toHaveLength(3);
		expect(container.querySelectorAll("mark[data-match-active]")).toHaveLength(1);
	});

	it("shows 0 of 0 and disables navigation when nothing matches", async () => {
		const user = userEvent.setup();
		render(<LogViewer lines={lines} following={false} />);
		await user.type(screen.getByRole("searchbox"), "zzz");
		expect(screen.getByText("0 of 0")).toBeTruthy();
		expect((screen.getByRole("button", { name: "Next match" }) as HTMLButtonElement).disabled).toBe(
			true,
		);
	});

	it("Enter and Shift+Enter move through matches, wrapping at both ends, and scroll them into view", async () => {
		const user = userEvent.setup();
		render(<LogViewer lines={lines} following={false} />);
		const input = screen.getByRole("searchbox");
		await user.type(input, "error");
		scrollTo.mockClear();
		await user.keyboard("{Enter}");
		expect(screen.getByText("2 of 3")).toBeTruthy();
		await user.keyboard("{Enter}");
		expect(screen.getByText("3 of 3")).toBeTruthy();
		await user.keyboard("{Enter}");
		expect(screen.getByText("1 of 3")).toBeTruthy();
		await user.keyboard("{Shift>}{Enter}{/Shift}");
		expect(screen.getByText("3 of 3")).toBeTruthy();
		expect(scrollTo).toHaveBeenCalled();
	});

	it("Escape clears the query and the highlights", async () => {
		const user = userEvent.setup();
		const { container } = render(<LogViewer lines={lines} following={false} />);
		const input = screen.getByRole("searchbox") as HTMLInputElement;
		await user.type(input, "ok");
		expect(container.querySelectorAll("mark").length).toBeGreaterThan(0);
		await user.keyboard("{Escape}");
		expect(input.value).toBe("");
		expect(container.querySelectorAll("mark")).toHaveLength(0);
		expect(screen.queryByText(/ of /)).toBeNull();
	});

	it("turns following off when jumping to a match", async () => {
		const user = userEvent.setup();
		const onFollowingChange = vi.fn();
		render(<LogViewer lines={lines} following onFollowingChange={onFollowingChange} />);
		await user.type(screen.getByRole("searchbox"), "ok");
		expect(onFollowingChange).toHaveBeenCalledWith(false);
	});

	it("keeps counts live as new lines stream in", async () => {
		const user = userEvent.setup();
		const { rerender } = render(<LogViewer lines={lines} following={false} />);
		await user.type(screen.getByRole("searchbox"), "error");
		rerender(<LogViewer lines={[...lines, { id: 5, text: "error again" }]} following={false} />);
		expect(screen.getByText("1 of 4")).toBeTruthy();
	});
});

describe("LogViewer follow", () => {
	it("is on by default, toggles uncontrolled, and reports changes", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<LogViewer lines={makeLines(3)} onFollowingChange={onChange} />);
		const toggle = screen.getByRole("button", { name: "Follow" });
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		await user.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		expect(onChange).toHaveBeenLastCalledWith(false);
		await user.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		expect(onChange).toHaveBeenLastCalledWith(true);
	});

	it("scrolls to the newest line when following and stays put when not", () => {
		const { rerender } = render(<LogViewer lines={makeLines(200)} following />);
		expect(scrollTo).toHaveBeenCalled();
		scrollTo.mockClear();
		rerender(<LogViewer lines={makeLines(210)} following />);
		expect(scrollTo).toHaveBeenCalled();
		scrollTo.mockClear();
		rerender(<LogViewer lines={makeLines(220)} following={false} />);
		expect(scrollTo).not.toHaveBeenCalled();
	});

	it("turns off when the user scrolls up", () => {
		const onChange = vi.fn();
		render(<LogViewer lines={makeLines(500)} following onFollowingChange={onChange} />);
		fireEvent.wheel(screen.getByRole("log"), { deltaY: -40 });
		expect(onChange).toHaveBeenCalledWith(false);
	});

	it("turns off when scrollTop decreases away from the bottom, but not when it grows", () => {
		const onChange = vi.fn();
		render(<LogViewer lines={makeLines(500)} following onFollowingChange={onChange} />);
		const log = screen.getByRole("log");
		log.scrollTop = 5000;
		fireEvent.scroll(log);
		expect(onChange).not.toHaveBeenCalled();
		log.scrollTop = 3000;
		fireEvent.scroll(log);
		expect(onChange).toHaveBeenCalledWith(false);
	});

	it("offers Jump to latest only after new lines arrive while not following", async () => {
		const user = userEvent.setup();
		render(<Harness />);
		expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
		await user.click(screen.getByRole("button", { name: "append" }));
		const jump = screen.getByRole("button", { name: /Jump to latest/ });
		expect(jump.textContent).toContain("5");
		await user.click(jump);
		expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
		expect(screen.getByRole("button", { name: "Follow" }).getAttribute("aria-pressed")).toBe(
			"true",
		);
	});

	it("does not offer Jump to latest while following", async () => {
		const { rerender } = render(<LogViewer lines={makeLines(10)} following />);
		await act(async () => {
			rerender(<LogViewer lines={makeLines(30)} following />);
		});
		expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
	});
});
