import type { LogLine } from "@/ui/log-viewer";

export const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
type Level = (typeof LEVELS)[number];

export const ANY = "any";
/** Most lines the page keeps; older ones are dropped as new ones arrive. */
const MAX_LINES = 5000;

export interface PlatformRecord {
	time: number;
	level: Level;
	module: string;
	msg: string;
	[key: string]: unknown;
}

export interface FilterState {
	level: string;
	module: string;
	requestId: string;
	search: string;
}

export const EMPTY_FILTERS: FilterState = { level: ANY, module: ANY, requestId: "", search: "" };

export interface LogInput {
	level?: Level;
	module?: string;
	requestId?: string;
	search?: string;
}

/** Filter bar to the `logs.platform.query` / `tail` input. Blank and "any" values are dropped. */
export function toLogInput(filters: FilterState): LogInput {
	const input: LogInput = {};
	const level = LEVELS.find((l) => l === filters.level);
	if (level) input.level = level;
	if (filters.module !== ANY && filters.module) input.module = filters.module;
	const requestId = filters.requestId.trim();
	if (requestId) input.requestId = requestId.slice(0, 64);
	const search = filters.search.trim();
	if (search) input.search = search.slice(0, 200);
	return input;
}

function recordKey(r: PlatformRecord): string {
	return `${r.time}|${r.level}|${r.module}|${r.msg}|${typeof r.requestId === "string" ? r.requestId : ""}`;
}

/**
 * Appends records, skipping exact duplicates (the history query and the tail can overlap by a
 * moment) and keeping only the newest `MAX_LINES`. Never mutates the inputs.
 */
export function mergeRecords(
	existing: readonly PlatformRecord[],
	incoming: readonly PlatformRecord[],
	max = MAX_LINES,
): PlatformRecord[] {
	if (incoming.length === 0) return existing as PlatformRecord[];
	const seen = new Set(existing.slice(-200).map(recordKey));
	const fresh: PlatformRecord[] = [];
	for (const r of incoming) {
		const key = recordKey(r);
		if (seen.has(key)) continue;
		seen.add(key);
		fresh.push(r);
	}
	if (fresh.length === 0) return existing as PlatformRecord[];
	const all = [...existing, ...fresh];
	return all.length > max ? all.slice(all.length - max) : all;
}

const COLOR: Record<Level, string> = {
	trace: "\u001b[90m",
	debug: "\u001b[90m",
	info: "\u001b[32m",
	warn: "\u001b[33m",
	error: "\u001b[31m",
	fatal: "\u001b[1;31m",
};
const RESET = "\u001b[0m";
const HIDDEN_KEYS = new Set(["time", "level", "module", "msg", "pid", "hostname", "v"]);

/** "level module message key=value" with an ANSI-coloured level, which the viewer renders as colour. */
function recordText(r: PlatformRecord): string {
	const extras = Object.entries(r)
		.filter(([k, v]) => !HIDDEN_KEYS.has(k) && v !== undefined && v !== null)
		.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
		.join(" ");
	const level = r.level.toUpperCase().padEnd(5);
	return `${COLOR[r.level]}${level}${RESET} \u001b[36m${r.module}${RESET} ${r.msg}${extras ? ` \u001b[90m${extras}${RESET}` : ""}`;
}

export function recordsToLines(records: readonly PlatformRecord[]): LogLine[] {
	return records.map((r, i) => ({
		// time + position keeps ids stable while older lines are trimmed off the front
		id: `${r.time}-${recordKey(r).length}-${i}`,
		ts: r.time,
		stream: r.level === "error" || r.level === "fatal" ? ("stderr" as const) : ("stdout" as const),
		text: recordText(r),
	}));
}

/** Distinct request ids, newest first, for the click-through strip. */
export function recentRequestIds(records: readonly PlatformRecord[], limit = 8): string[] {
	const out: string[] = [];
	for (let i = records.length - 1; i >= 0 && out.length < limit; i--) {
		const id = records[i]?.requestId;
		if (typeof id === "string" && id && !out.includes(id)) out.push(id);
	}
	return out;
}
