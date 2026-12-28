import { describe, expect, it } from "vitest";
import { ANSI_PALETTE, parseAnsi, stripAnsi } from "./ansi";

const ESC = "\u001b";
const sgr = (params: string) => `${ESC}[${params}m`;

describe("parseAnsi", () => {
	it("returns one unstyled span for plain text and none for empty input", () => {
		expect(parseAnsi("hello")).toEqual([{ text: "hello" }]);
		expect(parseAnsi("")).toEqual([]);
	});

	it("maps the 16 standard and bright foreground and background colours", () => {
		expect(parseAnsi(`${sgr("31")}err`)).toEqual([{ text: "err", fg: ANSI_PALETTE[1] }]);
		expect(parseAnsi(`${sgr("37")}x`)[0]?.fg).toBe(ANSI_PALETTE[7]);
		expect(parseAnsi(`${sgr("92")}ok`)[0]?.fg).toBe(ANSI_PALETTE[10]);
		expect(parseAnsi(`${sgr("97")}x`)[0]?.fg).toBe(ANSI_PALETTE[15]);
		expect(parseAnsi(`${sgr("42")}x`)[0]?.bg).toBe(ANSI_PALETTE[2]);
		expect(parseAnsi(`${sgr("104")}x`)[0]?.bg).toBe(ANSI_PALETTE[12]);
	});

	it("keeps the palette muted: no channel pegged at the neon extreme except bright white", () => {
		for (const [i, hex] of ANSI_PALETTE.entries()) {
			expect(hex).toMatch(/^#[0-9a-f]{6}$/);
			if (i === 15) continue;
			const channels = [1, 3, 5].map((p) => Number.parseInt(hex.slice(p, p + 2), 16));
			expect(Math.max(...channels)).toBeLessThan(0xff);
		}
	});

	it("resets with 0 and with an empty parameter list", () => {
		expect(parseAnsi(`${sgr("1;31")}a${sgr("0")}b`)).toEqual([
			{ text: "a", fg: ANSI_PALETTE[1], bold: true },
			{ text: "b" },
		]);
		expect(parseAnsi(`${sgr("31")}a${ESC}[mb`)).toEqual([
			{ text: "a", fg: ANSI_PALETTE[1] },
			{ text: "b" },
		]);
	});

	it("handles bold, dim, italic, underline and their off codes", () => {
		expect(parseAnsi(`${sgr("1")}a${sgr("2")}b${sgr("3")}c${sgr("4")}d`)).toEqual([
			{ text: "a", bold: true },
			{ text: "b", bold: true, dim: true },
			{ text: "c", bold: true, dim: true, italic: true },
			{ text: "d", bold: true, dim: true, italic: true, underline: true },
		]);
		expect(parseAnsi(`${sgr("1;2;3;4")}a${sgr("22")}b${sgr("23")}c${sgr("24")}d`)).toEqual([
			{ text: "a", bold: true, dim: true, italic: true, underline: true },
			{ text: "b", italic: true, underline: true },
			{ text: "c", underline: true },
			{ text: "d" },
		]);
	});

	it("handles default colour codes 39 and 49", () => {
		expect(parseAnsi(`${sgr("31;42")}a${sgr("39")}b${sgr("49")}c`)).toEqual([
			{ text: "a", fg: ANSI_PALETTE[1], bg: ANSI_PALETTE[2] },
			{ text: "b", bg: ANSI_PALETTE[2] },
			{ text: "c" },
		]);
	});

	it("parses 256-colour: palette range, 6x6x6 cube and grayscale ramp", () => {
		expect(parseAnsi(`${sgr("38;5;9")}x`)[0]?.fg).toBe(ANSI_PALETTE[9]);
		expect(parseAnsi(`${sgr("38;5;16")}x`)[0]?.fg).toBe("rgb(0, 0, 0)");
		expect(parseAnsi(`${sgr("38;5;196")}x`)[0]?.fg).toBe("rgb(255, 0, 0)");
		expect(parseAnsi(`${sgr("48;5;231")}x`)[0]?.bg).toBe("rgb(255, 255, 255)");
		expect(parseAnsi(`${sgr("38;5;232")}x`)[0]?.fg).toBe("rgb(8, 8, 8)");
		expect(parseAnsi(`${sgr("38;5;255")}x`)[0]?.fg).toBe("rgb(238, 238, 238)");
	});

	it("parses truecolor foreground and background", () => {
		expect(parseAnsi(`${sgr("38;2;12;200;99")}x`)).toEqual([{ text: "x", fg: "rgb(12, 200, 99)" }]);
		expect(parseAnsi(`${sgr("48;2;1;2;3")}x`)).toEqual([{ text: "x", bg: "rgb(1, 2, 3)" }]);
	});

	it("parses colon-separated colour forms, with and without colour-space id", () => {
		expect(parseAnsi(`${sgr("38:5:196")}x`)[0]?.fg).toBe("rgb(255, 0, 0)");
		expect(parseAnsi(`${sgr("38:2:10:20:30")}x`)[0]?.fg).toBe("rgb(10, 20, 30)");
		expect(parseAnsi(`${sgr("38:2::10:20:30")}x`)[0]?.fg).toBe("rgb(10, 20, 30)");
	});

	it("applies combined parameters in one sequence in order, including after an extended colour", () => {
		expect(parseAnsi(`${sgr("1;38;5;196;4;42")}x`)).toEqual([
			{ text: "x", fg: "rgb(255, 0, 0)", bg: ANSI_PALETTE[2], bold: true, underline: true },
		]);
		expect(parseAnsi(`${sgr("38;2;1;2;3;1")}x`)).toEqual([
			{ text: "x", fg: "rgb(1, 2, 3)", bold: true },
		]);
	});

	it("merges adjacent runs with identical style into one span", () => {
		expect(parseAnsi(`${sgr("31")}a${sgr("31")}b${sgr("1")}${sgr("22")}c`)).toEqual([
			{ text: "abc", fg: ANSI_PALETTE[1] },
		]);
	});

	it("does not create empty spans for back-to-back sequences", () => {
		expect(parseAnsi(`${sgr("31")}${sgr("0")}${sgr("32")}`)).toEqual([]);
	});

	it("ignores unknown SGR codes but keeps the known ones in the same sequence", () => {
		expect(parseAnsi(`${sgr("999;1")}x`)).toEqual([{ text: "x", bold: true }]);
		expect(parseAnsi(`${sgr("53;31")}x`)).toEqual([{ text: "x", fg: ANSI_PALETTE[1] }]);
	});

	it("drops out-of-range or truncated extended colours without throwing", () => {
		expect(parseAnsi(`${sgr("38;5;300")}x`)).toEqual([{ text: "x" }]);
		expect(parseAnsi(`${sgr("38;2;300;0;0")}x`)).toEqual([{ text: "x" }]);
		expect(parseAnsi(`${sgr("38;5")}x`)).toEqual([{ text: "x" }]);
		expect(parseAnsi(`${sgr("38;2;1;2")}x`)).toEqual([{ text: "x" }]);
		expect(parseAnsi(`${sgr("38;9;1")}x`)).toEqual([{ text: "x" }]);
	});

	it("drops non-SGR CSI sequences (cursor, erase, private modes)", () => {
		expect(parseAnsi(`a${ESC}[2Kb${ESC}[1;1Hc${ESC}[?25ld`)).toEqual([{ text: "abcd" }]);
	});

	it("drops OSC sequences terminated by BEL or ST", () => {
		expect(parseAnsi(`a${ESC}]0;title\u0007b${ESC}]8;;http://x${ESC}\\c`)).toEqual([
			{ text: "abc" },
		]);
	});

	it("drops two-character escapes and charset selects", () => {
		expect(parseAnsi(`a${ESC}cb${ESC}(Bc`)).toEqual([{ text: "abc" }]);
	});

	it("never leaks escape characters for malformed or truncated input", () => {
		const inputs = [
			`${ESC}`,
			`text${ESC}`,
			`${ESC}[`,
			`${ESC}[31`,
			`${ESC}[3;`,
			`${ESC}[31\nrest`,
			`${ESC}[${ESC}[31mred`,
			`${ESC}]0;never terminated`,
			`${ESC}[1;2;3;4;5;6;7`,
			`${ESC}[31;m x`,
			`${ESC}[;;;m x`,
			`${ESC}[99999999999999999999m x`,
			`${ESC}[31 mx`,
			`${ESC}[-1mx`,
		];
		for (const input of inputs) {
			const spans = parseAnsi(input);
			for (const span of spans) expect(span.text).not.toContain(ESC);
			expect(stripAnsi(input)).not.toContain(ESC);
		}
	});

	it("keeps text that follows a malformed sequence", () => {
		expect(
			parseAnsi(`${ESC}[31\nrest`)
				.map((s) => s.text)
				.join(""),
		).toBe("\nrest");
		expect(parseAnsi(`${ESC}[${ESC}[31mred`)).toEqual([{ text: "red", fg: ANSI_PALETTE[1] }]);
		expect(
			parseAnsi(`${ESC}[31 mx`)
				.map((s) => s.text)
				.join(""),
		).toBe("x");
	});

	it("preserves non-ASCII text and treats `[` outside an escape literally", () => {
		expect(parseAnsi(`${sgr("32")}✓ built [ok] 日本語`)).toEqual([
			{ text: "✓ built [ok] 日本語", fg: ANSI_PALETTE[2] },
		]);
	});
});

describe("stripAnsi", () => {
	it("removes SGR, cursor and OSC sequences and leaves text intact", () => {
		expect(stripAnsi(`${sgr("1;31")}fail${sgr("0")}: ${ESC}[2Kdone${ESC}]0;t\u0007!`)).toBe(
			"fail: done!",
		);
	});

	it("returns the identical string when there is nothing to strip", () => {
		expect(stripAnsi("plain [31m text")).toBe("plain [31m text");
	});

	it("agrees with the concatenated parseAnsi text", () => {
		const input = `a${sgr("31")}b${ESC}[Kc${ESC}[3`;
		expect(stripAnsi(input)).toBe(
			parseAnsi(input)
				.map((s) => s.text)
				.join(""),
		);
	});
});
