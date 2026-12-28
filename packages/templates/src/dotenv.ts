import { ENV_KEY_RE } from "@wcws/shared";
import { isSecretEntry } from "./secret-entry";

export const MAX_DOTENV_BYTES = 64 * 1024;
const MAX_DOTENV_ENTRIES = 512;

export type DotenvEntry = { key: string; value: string };
export type DotenvProblem = { line: number; message: string };

type Scanned =
	| { kind: "entry"; key: string; value: string; from: number; to: number }
	| { kind: "problem"; line: number; message: string; from: number; to: number }
	| { kind: "skip"; from: number; to: number };

const unquote = (value: string): string =>
	value.replace(/\\([nrt"\\$])/g, (_m, c: string) =>
		c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c,
	);

function closingQuote(text: string, quote: string): number {
	for (let i = 1; i < text.length; i++) {
		const ch = text.charAt(i);
		if (ch === "\\" && quote === '"') i++;
		else if (ch === quote) return i;
	}
	return -1;
}

/**
 * Walks `.env` text line by line. A quoted value may span lines (private keys), so a continuation line
 * is never read as an entry of its own: that is what keeps a multi-line secret from leaking through
 * `redactDotenv`.
 */
function scan(text: string): Scanned[] {
	const lines = text.split(/\r?\n/);
	const out: Scanned[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = (lines[index] ?? "").trim();
		if (line === "" || line.startsWith("#")) {
			out.push({ kind: "skip", from: index, to: index });
			continue;
		}
		const eq = line.indexOf("=");
		const key = line
			.slice(0, Math.max(eq, 0))
			.replace(/^export\s+/, "")
			.trim();
		if (eq === -1 || !ENV_KEY_RE.test(key)) {
			out.push({
				kind: "problem",
				line: index + 1,
				message:
					eq === -1 ? "expected KEY=value" : `"${key.slice(0, 40)}" is not a valid variable name`,
				from: index,
				to: index,
			});
			continue;
		}
		let rest = line.slice(eq + 1).trim();
		const quote = rest.charAt(0);
		let end = index;
		if (quote === "'" || quote === '"') {
			let closing = closingQuote(rest, quote);
			while (closing === -1 && end + 1 < lines.length) {
				end++;
				rest = `${rest}\n${lines[end] ?? ""}`;
				closing = closingQuote(rest, quote);
			}
			if (closing === -1) {
				out.push({
					kind: "problem",
					line: index + 1,
					message: "unterminated quote",
					from: index,
					to: end,
				});
				index = end;
				continue;
			}
			const inner = rest.slice(1, closing);
			out.push({
				kind: "entry",
				key,
				value: quote === "'" ? inner : unquote(inner),
				from: index,
				to: end,
			});
		} else {
			const hash = rest.search(/\s#/);
			out.push({
				kind: "entry",
				key,
				value: (hash === -1 ? rest : rest.slice(0, hash)).trim(),
				from: index,
				to: index,
			});
		}
		index = end;
	}
	return out;
}

/**
 * `.env` text: `KEY=value`, `export KEY=value`, `#` comments, single quotes (literal), double quotes
 * (with `\n`, `\t`, `\"`, `\\` escapes), unquoted values with a trailing ` #` comment. There is no
 * expansion here; compose resolves `${VAR}` inside values when the file is applied. Later entries win.
 */
export function parseDotenv(text: string): { entries: DotenvEntry[]; problems: DotenvProblem[] } {
	if (new TextEncoder().encode(text).length > MAX_DOTENV_BYTES) {
		return { entries: [], problems: [{ line: 0, message: "the .env text is larger than 64 KiB" }] };
	}
	const problems: DotenvProblem[] = [];
	const map = new Map<string, string>();
	for (const item of scan(text)) {
		if (item.kind === "problem") problems.push({ line: item.line, message: item.message });
		else if (item.kind === "entry") {
			map.set(item.key, item.value);
			if (map.size > MAX_DOTENV_ENTRIES) {
				problems.push({
					line: item.from + 1,
					message: `more than ${MAX_DOTENV_ENTRIES} variables`,
				});
				break;
			}
		}
	}
	return { entries: [...map].map(([key, value]) => ({ key, value })), problems };
}

/**
 * Removes the credential-looking entries of a `.env` text and returns their keys. What is left is safe
 * to put in an export or to show to anyone who may read the stack. Lines that cannot be read as an
 * entry (and therefore might be part of a secret) are dropped too; comments and blank lines stay.
 */
export function redactDotenv(text: string): { text: string; secretKeys: string[] } {
	const lines = text.split(/\r?\n/);
	const secretKeys: string[] = [];
	const kept: string[] = [];
	for (const item of scan(text)) {
		if (item.kind === "skip") kept.push(lines[item.from] ?? "");
		else if (item.kind === "entry") {
			if (isSecretEntry(item.key, { text: item.value, generated: false, origin: null })) {
				if (!secretKeys.includes(item.key)) secretKeys.push(item.key);
			} else kept.push(...lines.slice(item.from, item.to + 1));
		}
	}
	return { text: kept.join("\n"), secretKeys };
}

/** Shown in place of a credential-looking value. Saving the text back with the marker keeps the stored value. */
export const DOTENV_MASK = "********";

/** Replaces the value of every credential-looking entry with `DOTENV_MASK`; everything else is untouched. */
export function maskDotenv(text: string): string {
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	for (const item of scan(text)) {
		if (item.kind === "skip") out.push(lines[item.from] ?? "");
		else if (item.kind === "entry") {
			out.push(
				isSecretEntry(item.key, { text: item.value, generated: false, origin: null })
					? `${item.key}=${DOTENV_MASK}`
					: lines.slice(item.from, item.to + 1).join("\n"),
			);
		}
	}
	return out.join("\n");
}

const formatValue = (value: string): string =>
	/^[A-Za-z0-9_./:@+,-]*$/.test(value)
		? value
		: `"${value
				.replace(/\\/g, "\\\\")
				.replace(/"/g, '\\"')
				.replace(/\n/g, "\\n")
				.replace(/\r/g, "\\r")
				.replace(/\t/g, "\\t")}"`;

/**
 * Puts the stored value back wherever the incoming text still carries `DOTENV_MASK`. `unresolved` lists
 * the keys that are masked in the incoming text but have no stored value (the caller must reject those).
 */
export function unmaskDotenv(
	incoming: string,
	stored: string,
): { text: string; unresolved: string[] } {
	const known = new Map(parseDotenv(stored).entries.map((e) => [e.key, e.value]));
	const lines = incoming.split(/\r?\n/);
	const unresolved: string[] = [];
	const out: string[] = [];
	for (const item of scan(incoming)) {
		if (item.kind === "skip") out.push(lines[item.from] ?? "");
		else if (item.kind === "entry") {
			if (item.value !== DOTENV_MASK) {
				out.push(...lines.slice(item.from, item.to + 1));
				continue;
			}
			const value = known.get(item.key);
			if (value === undefined) unresolved.push(item.key);
			else out.push(`${item.key}=${formatValue(value)}`);
		} else out.push(...lines.slice(item.from, item.to + 1));
	}
	return { text: out.join("\n"), unresolved };
}
