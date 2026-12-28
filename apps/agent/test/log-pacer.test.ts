import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogPacer } from "../src/log-pacer";

describe("LogPacer", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	const pacer = (linesPerSecond: number, maxQueued: number) => {
		const sent: string[] = [];
		return { sent, lines: new LogPacer((line) => sent.push(line), { linesPerSecond, maxQueued }) };
	};
	const numbered = (from: number, to: number) =>
		Array.from({ length: to - from }, (_, i) => `line ${from + i}`);

	it("sends lines within the pace at once", () => {
		const { sent, lines } = pacer(100, 1000);
		for (const line of numbered(0, 5)) lines.push(line);
		expect(sent).toEqual(numbered(0, 5));
	});

	it("spreads a burst over time, in order, without losing a line", () => {
		const { sent, lines } = pacer(100, 1000);
		for (const line of numbered(0, 250)) lines.push(line);
		// Ten lines per tenth of a second.
		expect(sent).toHaveLength(10);
		vi.advanceTimersByTime(1000);
		expect(sent).toHaveLength(110);
		vi.advanceTimersByTime(2000);
		expect(sent).toEqual(numbered(0, 250));
	});

	it("flush sends what still waits, so the end of the output is there before the result", () => {
		const { sent, lines } = pacer(100, 1000);
		for (const line of numbered(0, 250)) lines.push(line);
		lines.flush();
		expect(sent).toEqual(numbered(0, 250));
		// Nothing is sent twice afterwards.
		vi.advanceTimersByTime(5000);
		expect(sent).toHaveLength(250);
	});

	it("keeps the start and the end of a flood and says how much is missing in between", () => {
		const { sent, lines } = pacer(100, 50);
		for (const line of numbered(0, 10_000)) lines.push(line);
		lines.push("ERROR: relation already exists");
		lines.flush();
		// The first lines went out at once, the newest 50 waited, and one line stands for the rest.
		expect(sent.slice(0, 10)).toEqual(numbered(0, 10));
		expect(sent[10]).toBe(
			"[9941 lines of output were left out here: the command printed faster than the connection carries]",
		);
		expect(sent.at(-1)).toBe("ERROR: relation already exists");
		expect(sent).toHaveLength(10 + 1 + 50);
		expect(sent.slice(11, 13)).toEqual(numbered(9951, 9953));
	});

	it("goes quiet when there is nothing to send and starts again with the next line", () => {
		const { sent, lines } = pacer(100, 1000);
		lines.push("one");
		vi.advanceTimersByTime(1000);
		expect(vi.getTimerCount()).toBe(0);
		lines.push("two");
		expect(sent).toEqual(["one", "two"]);
		lines.flush();
		expect(vi.getTimerCount()).toBe(0);
	});
});
