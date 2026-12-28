import { ENV_KEY_RE } from "@wcws/shared";

export interface DotenvEntry {
	key: string;
	value: string;
}

interface DotenvProblem {
	/** 1-based line where the problem starts. */
	line: number;
	message: string;
}

export interface DotenvResult {
	/** One entry per key, in first-seen order; a repeated key keeps its last value. */
	entries: DotenvEntry[];
	problems: DotenvProblem[];
	/** Keys that appeared more than once. */
	duplicates: string[];
}

const ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

/** Reads a double-quoted value starting after the opening quote. Returns the value and the index after the closing quote. */
function readDoubleQuoted(text: string, from: number): { value: string; end: number } | null {
	let value = "";
	for (let i = from; i < text.length; i++) {
		const ch = text[i] ?? "";
		if (ch === "\\" && i + 1 < text.length) {
			const next = text[i + 1] ?? "";
			value += ESCAPES[next] ?? `\\${next}`;
			i++;
		} else if (ch === '"') {
			return { value, end: i + 1 };
		} else {
			value += ch;
		}
	}
	return null;
}

/**
 * Parses dotenv text the way people paste it: `KEY=value`, `export KEY=value`, quoted values that
 * may span lines, `#` comments (also trailing, after whitespace), blank lines. Single quotes are
 * literal. No variable expansion: values are stored exactly as written.
 */
export function parseDotenv(text: string): DotenvResult {
	const source = text.replace(/\r\n?/g, "\n");
	const lineStarts: number[] = [0];
	for (let i = 0; i < source.length; i++) if (source[i] === "\n") lineStarts.push(i + 1);
	const lineOf = (offset: number): number => {
		let lo = 0;
		let hi = lineStarts.length - 1;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			if ((lineStarts[mid] ?? 0) <= offset) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};

	const values = new Map<string, string>();
	const problems: DotenvProblem[] = [];
	const duplicates = new Set<string>();

	let pos = 0;
	while (pos < source.length) {
		const eol = source.indexOf("\n", pos);
		const lineEnd = eol === -1 ? source.length : eol;
		const raw = source.slice(pos, lineEnd);
		const lineNo = lineOf(pos);
		const trimmed = raw.trim();
		if (trimmed === "" || trimmed.startsWith("#")) {
			pos = lineEnd + 1;
			continue;
		}
		const eq = raw.indexOf("=");
		const left = (eq === -1 ? raw : raw.slice(0, eq)).trim().replace(/^export\s+/, "");
		if (eq === -1) {
			problems.push({ line: lineNo, message: "Expected KEY=value." });
			pos = lineEnd + 1;
			continue;
		}
		if (!ENV_KEY_RE.test(left)) {
			problems.push({
				line: lineNo,
				message: `"${left.slice(0, 40)}" is not a valid variable name.`,
			});
			pos = lineEnd + 1;
			continue;
		}

		const valueStart = pos + eq + 1;
		const rest = source.slice(valueStart, lineEnd);
		const lead = rest.length - rest.trimStart().length;
		const first = rest.trimStart()[0];
		let value: string;
		let next: number;
		if (first === '"') {
			const quoted = readDoubleQuoted(source, valueStart + lead + 1);
			if (!quoted) {
				problems.push({ line: lineNo, message: "Unterminated double quote." });
				pos = lineEnd + 1;
				continue;
			}
			value = quoted.value;
			const after = source.indexOf("\n", quoted.end);
			next = after === -1 ? source.length : after + 1;
		} else if (first === "'") {
			const close = source.indexOf("'", valueStart + lead + 1);
			if (close === -1) {
				problems.push({ line: lineNo, message: "Unterminated single quote." });
				pos = lineEnd + 1;
				continue;
			}
			value = source.slice(valueStart + lead + 1, close);
			const after = source.indexOf("\n", close);
			next = after === -1 ? source.length : after + 1;
		} else {
			value = rest.replace(/(^|\s)#.*$/, "").trim();
			next = lineEnd + 1;
		}
		if (values.has(left)) duplicates.add(left);
		values.set(left, value);
		pos = next;
	}

	return {
		entries: [...values].map(([key, value]) => ({ key, value })),
		problems,
		duplicates: [...duplicates],
	};
}
