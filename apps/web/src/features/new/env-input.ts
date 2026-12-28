import { ENV_KEY_RE } from "@wcws/shared";
import { parseDotenv } from "@/features/services/env-parser";
import { newRid } from "@/features/services/spec-form";

/** One variable of the guided form. `secret` rows become Berth secrets; their value never leaves this form as text. */
export interface EnvRow {
	rid: string;
	key: string;
	value: string;
	secret: boolean;
	/** The person flipped the lock, so a later rename does not decide again. */
	secretTouched: boolean;
}

/** Variables the browser bundle inlines at build time. They are public by design, so they are never made secret. */
const PUBLIC_PREFIXES = ["NEXT_PUBLIC_", "VITE_", "PUBLIC_", "REACT_APP_", "NUXT_PUBLIC_"] as const;

/** Names that contain these words are treated as secrets. */
const SENSITIVE_WORDS = ["SECRET", "TOKEN", "PASSWORD", "PASSWD", "CREDENTIAL", "PRIVATE"] as const;

/** `API_KEY`, `STRIPE-KEY`, `apiKey`, `APIKEY`, `KEY` count; `KEYBOARD` and `MONKEY_PATCH` do not. */
function hasKeyWord(name: string): boolean {
	const words = name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toUpperCase()
		.split(/[^A-Z0-9]+/)
		.filter(Boolean);
	return words.some((w) => w === "KEY" || w === "KEYS" || (w.length > 3 && w.endsWith("KEY")));
}

/** Whether a variable name looks like it holds something that must not be readable in the app settings. */
export function isSensitiveName(name: string): boolean {
	const upper = name.trim().toUpperCase();
	if (upper === "" || PUBLIC_PREFIXES.some((p) => upper.startsWith(p))) return false;
	return SENSITIVE_WORDS.some((w) => upper.includes(w)) || hasKeyWord(name);
}

export function newEnvRow(key = "", value = ""): EnvRow {
	return { rid: newRid(), key, value, secret: isSensitiveName(key), secretTouched: false };
}

const isBlank = (r: EnvRow): boolean => r.key.trim() === "" && r.value === "";

export interface PasteResult {
	rows: EnvRow[];
	/** Variables that were not in the list before. */
	added: number;
	/** Variables that were already there and took the pasted value. */
	updated: number;
	/** Lines that could not be read, ready to show. */
	problems: string[];
}

/**
 * Adds a pasted .env file, or plain KEY=value lines, to the list. Quotes, `export` prefixes, comments and blank
 * lines are read the way the full form reads them. A variable that is already listed keeps its place and its
 * lock choice and takes the new value; new ones are locked when their name looks sensitive.
 */
export function addPastedEnv(rows: readonly EnvRow[], text: string): PasteResult {
	const parsed = parseDotenv(text);
	const next = rows.filter((r) => !isBlank(r)).map((r) => ({ ...r }));
	let added = 0;
	let updated = 0;
	for (const entry of parsed.entries) {
		const at = next.findIndex((r) => r.key.trim() === entry.key);
		if (at >= 0) {
			next[at] = { ...(next[at] as EnvRow), value: entry.value };
			updated += 1;
		} else {
			next.push(newEnvRow(entry.key, entry.value));
			added += 1;
		}
	}
	return {
		rows: next,
		added,
		updated,
		problems: parsed.problems.map((p) => `Line ${p.line}: ${p.message}`),
	};
}

/** Renames a row. Until the lock was touched by hand, the new name decides whether the row is a secret. */
export function renameEnvRow(row: EnvRow, key: string): EnvRow {
	return row.secretTouched ? { ...row, key } : { ...row, key, secret: isSensitiveName(key) };
}

/** Flips the lock of a row for good: later renames no longer decide it. */
export function toggleEnvSecret(row: EnvRow): EnvRow {
	return { ...row, secret: !row.secret, secretTouched: true };
}

export interface EnvIssue {
	rid: string;
	field: "key" | "value";
	message: string;
}

/** What blocks a deploy in the variable list, in words a person can act on. Blank rows are ignored. */
export function envIssues(rows: readonly EnvRow[]): EnvIssue[] {
	const out: EnvIssue[] = [];
	const seen = new Set<string>();
	for (const r of rows) {
		if (isBlank(r)) continue;
		const key = r.key.trim();
		if (key === "") {
			out.push({ rid: r.rid, field: "key", message: "Give this variable a name." });
			continue;
		}
		if (!ENV_KEY_RE.test(key)) {
			out.push({
				rid: r.rid,
				field: "key",
				message: "Use letters, digits and underscores, and do not start with a digit.",
			});
		} else if (seen.has(key)) {
			out.push({ rid: r.rid, field: "key", message: `${key} is listed twice.` });
		}
		seen.add(key);
		if (r.secret && r.value === "") {
			out.push({ rid: r.rid, field: "value", message: "A secret needs a value." });
		}
	}
	return out;
}

/** The rows that carry a variable (blank rows dropped). */
export const filledEnvRows = (rows: readonly EnvRow[]): EnvRow[] => rows.filter((r) => !isBlank(r));
