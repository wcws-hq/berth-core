import { z } from "zod";

export const MAX_WATCH_PATHS = 32;
/** Changed files taken from one push payload. More than this and the list is treated as unknown. */
export const MAX_CHANGED_FILES = 5000;

/** Repository-relative glob: letters, digits and `. _ - / * ?` (plus `@ + ~` in names). No `..`, no absolute paths. */
const WATCH_PATH_RE = /^[A-Za-z0-9_.@+~*?/-]{1,255}$/;

export const WatchPathSchema = z
	.string()
	.regex(WATCH_PATH_RE, "letters, digits and . _ - / * ? @ + ~ (max 255)")
	.refine((p) => !p.startsWith("/"), "must be relative to the repository root")
	.refine((p) => !p.split("/").includes(".."), "must not contain '..'");

export const WatchPathsSchema = z.array(WatchPathSchema).max(MAX_WATCH_PATHS);

const regexCache = new Map<string, RegExp>();

/**
 * Glob to regular expression. `**` crosses directories (`a/**` matches everything below `a`,
 * `**` + `/x` matches `x` at any depth, including the top), `*` and `?` stay inside one path segment.
 * A pattern without a slash matches at any depth, like a `.gitignore` entry. A pattern that names a
 * directory (no wildcard in its last segment) also matches everything below it.
 */
function compile(pattern: string): RegExp {
	const cached = regexCache.get(pattern);
	if (cached) return cached;
	const trimmed = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
	let source = "";
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed.charAt(i);
		if (ch === "*" && trimmed.charAt(i + 1) === "*") {
			const atSegmentStart = i === 0 || trimmed.charAt(i - 1) === "/";
			if (atSegmentStart && trimmed.charAt(i + 2) === "/") {
				source += "(?:[^/]+/)*";
				i += 2;
			} else {
				source += ".*";
				i += 1;
			}
		} else if (ch === "*") source += "[^/]*";
		else if (ch === "?") source += "[^/]";
		else source += ch.replace(/[.+~@]/g, "\\$&");
	}
	const anchored = trimmed.includes("/") ? "" : "(?:.*/)?";
	const re = new RegExp(`^${anchored}${source}(?:/.*)?$`);
	regexCache.set(pattern, re);
	return re;
}

/** True when `file` (a repository-relative path) matches at least one pattern. */
export function matchesWatchPath(file: string, patterns: readonly string[]): boolean {
	const normalized = file.replace(/^\.\//, "");
	return patterns.some((p) => compile(p).test(normalized));
}

/**
 * Whether a push should deploy. No patterns means always. A null file list means the provider did not
 * tell us what changed (or told us too much), which fails open: a deploy that was not needed is cheap,
 * a missed one is not.
 */
export function pushTouchesWatchPaths(
	changedFiles: readonly string[] | null,
	patterns: readonly string[] | undefined,
): { deploy: boolean; reason: "no-patterns" | "unknown-files" | "match" | "no-match" } {
	if (!patterns || patterns.length === 0) return { deploy: true, reason: "no-patterns" };
	if (changedFiles === null) return { deploy: true, reason: "unknown-files" };
	return changedFiles.some((f) => matchesWatchPath(f, patterns))
		? { deploy: true, reason: "match" }
		: { deploy: false, reason: "no-match" };
}
