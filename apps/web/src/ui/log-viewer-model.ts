import { type AnsiSpan, stripAnsi } from "@/lib/ansi";

type LogStream = "stdout" | "stderr" | "system";

export interface LogLine {
	id: string | number;
	ts?: number | string | Date;
	stream?: LogStream;
	/** Raw text; may contain ANSI SGR escapes. */
	text: string;
}

export interface LogMatch {
	/** index into the `lines` array */
	lineIndex: number;
	/** offsets into the ANSI-stripped text, [start, end) */
	start: number;
	end: number;
}

/**
 * Lowercasing can change string length (e.g. "İ" -> "i̇"), which would misalign match
 * offsets with the original text. Fall back to a per-character fold that keeps length.
 */
function foldCase(text: string): string {
	const lower = text.toLowerCase();
	if (lower.length === text.length) return lower;
	let out = "";
	for (const ch of text) {
		const l = ch.toLowerCase();
		out += l.length === ch.length ? l : ch;
	}
	return out;
}

/** Every non-overlapping, case-insensitive occurrence of `query` in each line's visible text. */
export function findMatches(lines: readonly LogLine[], query: string): LogMatch[] {
	if (query === "") return [];
	const needle = foldCase(query);
	const matches: LogMatch[] = [];
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		const line = lines[lineIndex];
		if (line === undefined) continue;
		const hay = foldCase(stripAnsi(line.text));
		let from = hay.indexOf(needle);
		while (from !== -1) {
			matches.push({ lineIndex, start: from, end: from + needle.length });
			from = hay.indexOf(needle, from + needle.length);
		}
	}
	return matches;
}

export interface HighlightRange {
	start: number;
	end: number;
	/** index of this match within the whole result set */
	matchIndex: number;
}

export interface Segment {
	span: AnsiSpan;
	text: string;
	/** start offset of this segment in the stripped line; unique per line, so usable as a key */
	offset: number;
	/** matchIndex of the highlight covering this segment, if any */
	matchIndex?: number;
}

/**
 * Splits styled spans at match boundaries so highlights survive colour changes.
 * `ranges` must be sorted and non-overlapping (as produced by `findMatches`).
 */
export function segmentSpans(
	spans: readonly AnsiSpan[],
	ranges: readonly HighlightRange[],
): Segment[] {
	const out: Segment[] = [];
	let offset = 0;
	let r = 0;
	for (const span of spans) {
		const spanEnd = offset + span.text.length;
		let pos = offset;
		while (pos < spanEnd) {
			while (r < ranges.length && (ranges[r]?.end ?? 0) <= pos) r++;
			const range = ranges[r];
			if (range === undefined || range.start >= spanEnd) {
				out.push({ span, text: span.text.slice(pos - offset), offset: pos });
				pos = spanEnd;
			} else if (range.start > pos) {
				out.push({ span, text: span.text.slice(pos - offset, range.start - offset), offset: pos });
				pos = range.start;
			} else {
				const end = Math.min(range.end, spanEnd);
				out.push({
					span,
					text: span.text.slice(pos - offset, end - offset),
					offset: pos,
					matchIndex: range.matchIndex,
				});
				pos = end;
			}
		}
		offset = spanEnd;
	}
	return out;
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** `HH:MM:SS.mmm` in local time, or null when the value is not a usable timestamp. */
export function formatLogTimestamp(ts: LogLine["ts"]): string | null {
	if (ts === undefined) return null;
	const date = ts instanceof Date ? ts : new Date(ts);
	const time = date.getTime();
	if (Number.isNaN(time)) return null;
	return `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}.${pad(date.getMilliseconds(), 3)}`;
}
