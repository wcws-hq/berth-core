import { stripAnsi } from "@/lib/ansi";
import { findMatches, type HighlightRange } from "@/ui/log-viewer-model";
import { continuesEvent, detectLevel, type LogChannel, type LogLevel } from "./log-level";

/** One piece of output as `service.logs` delivers it: any number of lines, the last possibly unfinished. */
export interface LogChunk {
	channel: LogChannel;
	data: string;
}

export interface LogEvent {
	id: number;
	/** When it happened, in ms: the engine's timestamp, or the time it arrived when the node sent none. */
	time: number;
	level: LogLevel;
	stream: LogChannel;
	/** Raw text, ANSI escapes included; continuation lines are joined with a newline. */
	text: string;
}

export interface LogEventState {
	events: LogEvent[];
	/** Text after the last newline of each channel, completed by the next chunk. */
	carry: Record<LogChannel, string>;
	nextId: number;
}

export const INITIAL_EVENT_STATE: LogEventState = {
	events: [],
	carry: { stdout: "", stderr: "" },
	nextId: 1,
};

const LEADING_TIMESTAMP =
	/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})(?: |$)/;

/**
 * The engine's RFC 3339 timestamp at the start of a line, as ms, with the rest of the line. Without one the line
 * is returned whole and `time` is null. Fractions beyond milliseconds are cut, not rounded.
 */
export function parseTimestamp(line: string): { time: number | null; rest: string } {
	const match = LEADING_TIMESTAMP.exec(line);
	if (!match) return { time: null, rest: line };
	const [whole, date, clock, fraction = "", zone = "Z"] = match;
	const time = Date.parse(`${date}T${clock}.${fraction.padEnd(3, "0").slice(0, 3)}${zone}`);
	if (Number.isNaN(time)) return { time: null, rest: line };
	return { time, rest: line.slice(whole.length) };
}

/**
 * Fold chunks into events. A chunk may hold several lines or end mid-line; lines are cut on newlines per channel.
 * A line that continues the event above it (see `continuesEvent`) joins it instead of becoming a row, and blank
 * lines are dropped. Only the newest `limit` events are kept, oldest dropped first.
 */
export function appendLogChunks(
	state: LogEventState,
	chunks: readonly LogChunk[],
	now: number,
	limit: number,
): LogEventState {
	const carry = { ...state.carry };
	const events = [...state.events];
	let nextId = state.nextId;
	let changed = false;
	for (const chunk of chunks) {
		const parts = (carry[chunk.channel] + chunk.data).split("\n");
		carry[chunk.channel] = parts.pop() ?? "";
		for (const part of parts) {
			const line = part.replace(/\r$/, "");
			const { time, rest } = parseTimestamp(line);
			const last = events.at(-1);
			const previous = last ? { level: last.level, channel: last.stream } : undefined;
			if (last && continuesEvent(rest, chunk.channel, previous)) {
				events[events.length - 1] = { ...last, text: `${last.text}\n${rest}` };
				changed = true;
				continue;
			}
			if (stripAnsi(rest).trim() === "") continue;
			events.push({
				id: nextId++,
				time: time ?? now,
				level: detectLevel(rest, chunk.channel),
				stream: chunk.channel,
				text: rest,
			});
			changed = true;
		}
	}
	if (!changed && carry.stdout === state.carry.stdout && carry.stderr === state.carry.stderr) {
		return state;
	}
	return {
		events: events.length > limit ? events.slice(events.length - limit) : events,
		carry,
		nextId,
	};
}

/** The events plus text still waiting for its newline, so a prompt without one shows at once. */
export function withPending(state: LogEventState, now: number): LogEvent[] {
	const pending: LogEvent[] = [];
	for (const stream of ["stdout", "stderr"] as const) {
		const { time, rest } = parseTimestamp(state.carry[stream]);
		if (stripAnsi(rest).trim() === "") continue;
		pending.push({
			id: -(pending.length + 1),
			time: time ?? now,
			level: detectLevel(rest, stream),
			stream,
			text: rest,
		});
	}
	return pending.length === 0 ? state.events : [...state.events, ...pending];
}

/* ----------------------------------------------------------------- filter and search */

export type LevelFilter = LogLevel | "all";

/** Events of the chosen level whose visible text contains the query, case-insensitively. */
export function filterEvents(
	events: readonly LogEvent[],
	filter: { level: LevelFilter; query: string },
): LogEvent[] {
	const needle = filter.query.trim().toLowerCase();
	return events.filter(
		(e) =>
			(filter.level === "all" || e.level === filter.level) &&
			(needle === "" || stripAnsi(e.text).toLowerCase().includes(needle)),
	);
}

export interface Highlights {
	/** Every occurrence of the query across the events. */
	count: number;
	/** The occurrences of each event, by its index in the list, in order. */
	byIndex: ReadonlyMap<number, HighlightRange[]>;
}

/** Where the query occurs in the visible text of each event: for the marks and for "N matches". */
export function highlightEvents(events: readonly LogEvent[], query: string): Highlights {
	const byIndex = new Map<number, HighlightRange[]>();
	const matches = findMatches(events, query.trim());
	matches.forEach((m, matchIndex) => {
		const range = { start: m.start, end: m.end, matchIndex };
		const list = byIndex.get(m.lineIndex);
		if (list) list.push(range);
		else byIndex.set(m.lineIndex, [range]);
	});
	return { count: matches.length, byIndex };
}

/* --------------------------------------------------------------------- pause */

/** Events that arrived after the last one that was on screen when the view was paused. */
export function countNewEvents(frozen: readonly LogEvent[], live: readonly LogEvent[]): number {
	const lastShown = frozen.at(-1)?.id ?? 0;
	return live.filter((e) => e.id > lastShown).length;
}

/* ------------------------------------------------------------- text and files */

/** `2026-11-16T22:18:13.123Z [info] message`, one event per entry, ANSI removed. */
export function toPlainText(events: readonly LogEvent[]): string {
	return events
		.map((e) => `${new Date(e.time).toISOString()} [${e.level}] ${stripAnsi(e.text)}`)
		.join("\n");
}

const safe = (name: string): string =>
	name
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/\.{2,}/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "");

/** `<service>-<container>-<yyyymmdd-hhmmss>.log`, UTC, with anything unsafe in a name turned into a dash. */
export function downloadName(service: string, container: string, at: Date): string {
	const stamp = at
		.toISOString()
		.replace(/\.\d+Z$/, "")
		.replace(/[-:]/g, "")
		.replace("T", "-");
	return `${safe(service) || "service"}-${safe(container) || "all"}-${stamp}.log`;
}

const timeFormats = new Map<string, Intl.DateTimeFormat>();

/** Local date and time with seconds in the viewer's locale and zone: `11/16/26, 05:18:13 PM` in en-US. */
export function formatEventTime(time: number, locale?: string, timeZone?: string): string {
	const key = `${locale ?? ""}|${timeZone ?? ""}`;
	let format = timeFormats.get(key);
	if (!format) {
		format = new Intl.DateTimeFormat(locale, {
			year: "2-digit",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			...(timeZone ? { timeZone } : {}),
		});
		timeFormats.set(key, format);
	}
	return format.format(new Date(time));
}

/* ------------------------------------------------------------------- clears */

export interface ClearInfo {
	clearedAt: string;
	clearedBy: string | null;
}

export interface ClearMarkers {
	service: ClearInfo | null;
	containers: readonly (ClearInfo & { containerId: string })[];
}

/** The clear that hides lines from what is being read: the service's, or the chosen container's if it is later. */
export function applicableClear(
	markers: ClearMarkers | undefined,
	containerId: string | undefined,
): ClearInfo | null {
	if (!markers) return null;
	const own = containerId
		? markers.containers.find((c) => c.containerId === containerId)
		: undefined;
	const candidates = [markers.service, own ?? null].filter((c): c is ClearInfo => c !== null);
	return candidates.sort((a, b) => Date.parse(b.clearedAt) - Date.parse(a.clearedAt))[0] ?? null;
}

/** `9:41 AM` for a clear made today, the date as well for an earlier one, in the viewer's locale and zone. */
export function formatClearTime(
	iso: string,
	now: number = Date.now(),
	locale?: string,
	timeZone?: string,
): string {
	const when = new Date(iso);
	const zone = timeZone ? { timeZone } : {};
	const day = (d: Date) =>
		new Intl.DateTimeFormat(locale, { dateStyle: "short", ...zone }).format(d);
	const time = new Intl.DateTimeFormat(locale, { timeStyle: "short", ...zone }).format(when);
	return day(when) === day(new Date(now)) ? time : `${day(when)}, ${time}`;
}
