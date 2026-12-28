import { stripAnsi } from "@/lib/ansi";

export type LogLevel = "info" | "warning" | "error" | "debug";

export const LOG_LEVELS: readonly LogLevel[] = ["info", "warning", "error", "debug"];

export type LogChannel = "stdout" | "stderr";

/** The level a word names, whatever its case; undefined for anything that is not a level word. */
function fromWord(word: string): LogLevel | undefined {
	switch (word.toLowerCase()) {
		case "fatal":
		case "critical":
		case "crit":
		case "panic":
		case "error":
		case "err":
		case "severe":
		case "alert":
		case "emerg":
		case "emergency":
			return "error";
		case "warn":
		case "warning":
			return "warning";
		case "info":
		case "notice":
		case "information":
			return "info";
		case "debug":
		case "trace":
		case "verbose":
			return "debug";
		default:
			return undefined;
	}
}

/** Numeric levels as pino and bunyan write them: 10 trace to 60 fatal. */
function fromNumber(value: number): LogLevel | undefined {
	if (value >= 50) return "error";
	if (value >= 40) return "warning";
	if (value >= 30) return "info";
	if (value >= 10) return "debug";
	return undefined;
}

const JSON_LEVEL_KEYS = ["level", "severity", "lvl", "levelname", "log.level"] as const;

function fromJson(text: string): LogLevel | undefined {
	if (!text.startsWith("{") || !text.endsWith("}")) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const record = parsed as Record<string, unknown>;
	for (const key of JSON_LEVEL_KEYS) {
		const value = record[key];
		if (typeof value === "string") {
			const level = fromWord(value);
			if (level) return level;
		} else if (typeof value === "number") {
			const level = fromNumber(value);
			if (level) return level;
		}
	}
	return undefined;
}

const LOGFMT_LEVEL = /(?:^|\s)(?:level|lvl|severity|log_level)=("?)([A-Za-z]+)\1(?=\s|$)/;
const GLOG = /^([IWEF])\d{4} \d{2}:\d{2}:\d{2}/;
/** Upper-case level words count wherever they stand: `2026-11-16 ERROR db down`, `[WARN] slow`. */
const WORD_ANYWHERE =
	/(?<![A-Za-z0-9_])(FATAL|CRITICAL|PANIC|ERROR|ERR|WARNING|WARN|INFO|DEBUG|TRACE)(?![A-Za-z0-9_=])/;
/** Any case counts only near the start, where a prefix such as `error:` or `Warning -` lives. */
const WORD_NEAR_START =
	/(?<![A-Za-z0-9_])(fatal|critical|panic|error|err|warning|warn|info|debug|trace|notice)(?![A-Za-z0-9_=])/i;
const NEAR_START_CHARS = 48;

/**
 * The level of one log line. Order of evidence: a JSON object's `level`, `severity` or `lvl`; logfmt `level=`; a
 * glog prefix; an upper-case level word anywhere; a level word of any case near the start. A line that says
 * nothing is `error` when it came on stderr and `info` otherwise. Words must stand alone (`terror` is not
 * `error`), and HTTP status codes (404, 500) are never levels.
 */
export function detectLevel(text: string, channel: LogChannel = "stdout"): LogLevel {
	const plain = stripAnsi(text).trim();
	const json = fromJson(plain);
	if (json) return json;
	const logfmt = LOGFMT_LEVEL.exec(plain)?.[2];
	const logfmtLevel = logfmt ? fromWord(logfmt) : undefined;
	if (logfmtLevel) return logfmtLevel;
	const glog = GLOG.exec(plain)?.[1];
	if (glog) return glog === "I" ? "info" : glog === "W" ? "warning" : "error";
	const upper = WORD_ANYWHERE.exec(plain)?.[1];
	const upperLevel = upper ? fromWord(upper) : undefined;
	if (upperLevel) return upperLevel;
	const near = WORD_NEAR_START.exec(plain.slice(0, NEAR_START_CHARS))?.[1];
	const nearLevel = near ? fromWord(near) : undefined;
	if (nearLevel) return nearLevel;
	return channel === "stderr" ? "error" : "info";
}

/** Lines that open a new event: a date or clock, a bracket or brace, a level word, a glog or syslog prefix. */
const NEW_EVENT =
	/^(?:\d{4}[-/]\d{2}[-/]\d{2}|\d{1,2}:\d{2}:\d{2}|[[({<]|[IWEF]\d{4} |[A-Z][a-z]{2} +\d{1,2} |(?:fatal|critical|panic|error|err|warning|warn|info|debug|trace|notice)\b)/i;

/** Frames and wrappers that only ever belong to the line above them. */
const FRAME =
	/^(?:\s+at\s|\s*Caused by:|\s*\.\.\. \d+ more|Traceback \(|\s*File "|goroutine \d+|created by |\s*[}\])]\s*$|\s*\^+\s*$)/;

/**
 * Whether `text` continues the event above it instead of starting one: a blank line is nothing at all, an
 * indented line or a stack frame belongs to the line above, and after an error or a warning so does any line
 * that does not look like the start of a new event. Output on the other channel never continues an event.
 */
export function continuesEvent(
	text: string,
	channel: LogChannel,
	previous: { level: LogLevel; channel: LogChannel } | undefined,
): boolean {
	if (previous === undefined || previous.channel !== channel) return false;
	const plain = stripAnsi(text);
	if (plain.trim() === "") return false;
	if (/^[ \t]/.test(plain) || FRAME.test(plain)) return true;
	if (previous.level !== "error" && previous.level !== "warning") return false;
	return !NEW_EVENT.test(plain.trimStart()) && !WORD_ANYWHERE.test(plain);
}
