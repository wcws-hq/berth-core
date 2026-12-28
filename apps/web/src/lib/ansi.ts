/**
 * Dependency-free ANSI SGR parser. Output is plain data (spans) so callers render React
 * elements; nothing here ever produces markup. Anything that is not a well-formed SGR
 * sequence (other CSI, OSC, lone ESC, truncated sequences) is dropped without leaking
 * escape characters into the text.
 */

export interface AnsiSpan {
	text: string;
	/** CSS colour (hex or rgb()). */
	fg?: string;
	bg?: string;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
}

/** Muted, OLED-friendly 16 colour palette tuned to the design tokens. */
export const ANSI_PALETTE: readonly string[] = [
	// normal: black, red, green, yellow, blue, magenta, cyan, white
	"#52525b",
	"#e0626a",
	"#5ccf82",
	"#e0bd5c",
	"#6da9e0",
	"#b88ade",
	"#4dccb4",
	"#d4d4d8",
	// bright
	"#71717a",
	"#f4828a",
	"#86e5a2",
	"#f2d68a",
	"#93c5f4",
	"#d3a8f0",
	"#7be6d0",
	"#fafafa",
];

const ESC = "\u001b";

interface Style {
	fg?: string;
	bg?: string;
	bold?: boolean;
	dim?: boolean;
	italic?: boolean;
	underline?: boolean;
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

function color256(n: number): string | undefined {
	if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
	if (n < 16) return ANSI_PALETTE[n];
	if (n < 232) {
		const i = n - 16;
		const r = CUBE_LEVELS[Math.floor(i / 36)];
		const g = CUBE_LEVELS[Math.floor(i / 6) % 6];
		const b = CUBE_LEVELS[i % 6];
		return `rgb(${r}, ${g}, ${b})`;
	}
	const v = 8 + (n - 232) * 10;
	return `rgb(${v}, ${v}, ${v})`;
}

function colorRgb(r: number, g: number, b: number): string | undefined {
	for (const c of [r, g, b]) {
		if (!Number.isInteger(c) || c < 0 || c > 255) return undefined;
	}
	return `rgb(${r}, ${g}, ${b})`;
}

function parseNumber(raw: string | undefined): number {
	if (raw === undefined || raw === "") return 0;
	return /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
}

/** Colour operands must be present; a missing one is malformed rather than 0. */
function operand(raw: string | undefined): number {
	return raw === undefined ? Number.NaN : parseNumber(raw);
}

function setColor(style: Style, target: "fg" | "bg", value: string | undefined): void {
	if (value === undefined) return;
	style[target] = value;
}

/** Applies one SGR parameter list to `style`. Unknown or malformed codes are skipped. */
function applySgr(style: Style, paramString: string): void {
	const groups = paramString === "" ? ["0"] : paramString.split(";");
	for (let i = 0; i < groups.length; i++) {
		const group = groups[i] ?? "";
		// colon form: 38:5:n, 38:2:r:g:b, 38:2::r:g:b (colour-space id is skipped)
		if (group.includes(":")) {
			const sub = group.split(":");
			const head = parseNumber(sub[0]);
			if (head !== 38 && head !== 48) continue;
			const target = head === 38 ? "fg" : "bg";
			const mode = parseNumber(sub[1]);
			if (mode === 5) setColor(style, target, color256(operand(sub[2])));
			else if (mode === 2 && sub.length >= 5) {
				const [r, g, b] = sub.slice(-3).map(operand);
				setColor(style, target, colorRgb(r ?? Number.NaN, g ?? Number.NaN, b ?? Number.NaN));
			}
			continue;
		}

		const code = parseNumber(group);
		if (Number.isNaN(code)) continue;

		if (code === 38 || code === 48) {
			const target = code === 38 ? "fg" : "bg";
			const mode = parseNumber(groups[i + 1]);
			if (mode === 5) {
				setColor(style, target, color256(operand(groups[i + 2])));
				i += 2;
			} else if (mode === 2) {
				setColor(
					style,
					target,
					colorRgb(operand(groups[i + 2]), operand(groups[i + 3]), operand(groups[i + 4])),
				);
				i += 4;
			} else {
				// unknown extended-colour mode: its operands are unknowable, stop here
				return;
			}
			continue;
		}

		if (code === 0) {
			style.fg = undefined;
			style.bg = undefined;
			style.bold = undefined;
			style.dim = undefined;
			style.italic = undefined;
			style.underline = undefined;
		} else if (code === 1) style.bold = true;
		else if (code === 2) style.dim = true;
		else if (code === 3) style.italic = true;
		else if (code === 4) style.underline = true;
		else if (code === 22) {
			style.bold = undefined;
			style.dim = undefined;
		} else if (code === 23) style.italic = undefined;
		else if (code === 24) style.underline = undefined;
		else if (code >= 30 && code <= 37) style.fg = ANSI_PALETTE[code - 30];
		else if (code === 39) style.fg = undefined;
		else if (code >= 40 && code <= 47) style.bg = ANSI_PALETTE[code - 40];
		else if (code === 49) style.bg = undefined;
		else if (code >= 90 && code <= 97) style.fg = ANSI_PALETTE[code - 90 + 8];
		else if (code >= 100 && code <= 107) style.bg = ANSI_PALETTE[code - 100 + 8];
	}
}

function sameStyle(a: AnsiSpan, b: Style): boolean {
	return (
		a.fg === b.fg &&
		a.bg === b.bg &&
		a.bold === b.bold &&
		a.dim === b.dim &&
		a.italic === b.italic &&
		a.underline === b.underline
	);
}

interface Escape {
	/** index just past the sequence (always > start). */
	end: number;
	/** SGR parameter string when the sequence is a well-formed SGR, otherwise undefined. */
	sgr?: string;
}

/** Reads the escape sequence starting at `start` (which holds ESC). */
function readEscape(input: string, start: number): Escape {
	const next = input[start + 1];
	if (next === undefined) return { end: start + 1 };

	if (next === "[") {
		let i = start + 2;
		// parameter bytes 0x30-0x3F, intermediate bytes 0x20-0x2F, then a final byte 0x40-0x7E
		while (i < input.length) {
			const c = input.charCodeAt(i);
			if (c >= 0x30 && c <= 0x3f) i++;
			else break;
		}
		const params = input.slice(start + 2, i);
		while (i < input.length) {
			const c = input.charCodeAt(i);
			if (c >= 0x20 && c <= 0x2f) i++;
			else break;
		}
		const hasIntermediate = i > start + 2 + params.length;
		const final = input.charCodeAt(i);
		if (i < input.length && final >= 0x40 && final <= 0x7e) {
			const isSgr = input[i] === "m" && !hasIntermediate && /^[\d;:]*$/.test(params);
			return { end: i + 1, sgr: isSgr ? params : undefined };
		}
		// truncated or interrupted by a stray byte: drop what was consumed, keep the stray byte
		return { end: i };
	}

	if (next === "]" || next === "P" || next === "^" || next === "_" || next === "X") {
		// OSC / DCS / PM / APC / SOS: terminated by BEL or ST (ESC \); unterminated eats the rest
		let i = start + 2;
		while (i < input.length) {
			if (input[i] === "\u0007") return { end: i + 1 };
			if (input[i] === ESC && input[i + 1] === "\\") return { end: i + 2 };
			i++;
		}
		return { end: input.length };
	}

	// two-character escapes (ESC c, ESC 7, ...), including charset selects ESC ( B
	if (
		next === "(" ||
		next === ")" ||
		next === "*" ||
		next === "+" ||
		next === "#" ||
		next === "%"
	) {
		return { end: Math.min(input.length, start + 3) };
	}
	return { end: start + 2 };
}

export function parseAnsi(line: string): AnsiSpan[] {
	const spans: AnsiSpan[] = [];
	const style: Style = {};
	let last: AnsiSpan | undefined;

	const push = (text: string) => {
		if (text === "") return;
		if (last !== undefined && sameStyle(last, style)) {
			last.text += text;
			return;
		}
		const span: AnsiSpan = { text };
		if (style.fg !== undefined) span.fg = style.fg;
		if (style.bg !== undefined) span.bg = style.bg;
		if (style.bold) span.bold = true;
		if (style.dim) span.dim = true;
		if (style.italic) span.italic = true;
		if (style.underline) span.underline = true;
		spans.push(span);
		last = span;
	};

	let cursor = 0;
	while (cursor < line.length) {
		const esc = line.indexOf(ESC, cursor);
		if (esc === -1) {
			push(line.slice(cursor));
			break;
		}
		push(line.slice(cursor, esc));
		const seq = readEscape(line, esc);
		if (seq.sgr !== undefined) applySgr(style, seq.sgr);
		cursor = seq.end;
	}
	return spans;
}

/** Visible text of a line with every escape sequence removed. */
export function stripAnsi(line: string): string {
	if (!line.includes(ESC)) return line;
	let out = "";
	let cursor = 0;
	while (cursor < line.length) {
		const esc = line.indexOf(ESC, cursor);
		if (esc === -1) {
			out += line.slice(cursor);
			break;
		}
		out += line.slice(cursor, esc);
		cursor = readEscape(line, esc).end;
	}
	return out;
}
