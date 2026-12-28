/**
 * A resolved string plus where it came from. `generated` marks values that contain key material
 * produced by a template helper (they may never end up in plain env or argv). `origin` is set when
 * the whole value is exactly one variable, so equal values share one logical secret.
 */
export type Resolved = {
	text: string;
	generated: boolean;
	origin: string | null;
};

export type InterpolationResult = Resolved & { notes: string[] };

const TOKEN = /\$(?:\$|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
const BRACED = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-+?])(.*))?$/s;
const WHOLE_VAR = /^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*))$/;

const literal = (text: string): Resolved => ({ text, generated: false, origin: null });

/**
 * Docker Compose variable interpolation (`$VAR`, `${VAR}`, `${VAR:-d}`, `${VAR-d}`, `${VAR:+a}`,
 * `${VAR:?msg}`, `$$`). Unset variables become the empty string and are reported in `notes`.
 */
export function interpolate(
	raw: string,
	lookup: (name: string) => Resolved | undefined,
): InterpolationResult {
	const notes: string[] = [];
	let generated = false;
	const text = raw.replace(TOKEN, (match, braced: string | undefined, bare: string | undefined) => {
		if (match === "$$") return "$";
		const body = braced ?? bare ?? "";
		const m = BRACED.exec(body);
		if (!m) throw new Error(`cannot interpolate ${match}`);
		const [, name = "", colon, op, operand = ""] = m;
		const found = lookup(name);
		const present = colon ? found !== undefined && found.text !== "" : found !== undefined;
		let value: Resolved | null;
		if (op === "-") value = present && found ? found : literal(operand);
		else if (op === "+") value = present ? literal(operand) : null;
		else if (op === "?") {
			if (!present || !found) throw new Error(`required variable ${name} is not set: ${operand}`);
			value = found;
		} else {
			value = found ?? null;
			if (!value) notes.push(`variable ${name} is not set and was replaced by an empty string`);
		}
		if (!value) return "";
		generated ||= value.generated;
		return value.text;
	});
	const whole = WHOLE_VAR.exec(raw);
	const wholeName = whole?.[1] ?? whole?.[2];
	const source = wholeName ? lookup(wholeName) : undefined;
	const origin = wholeName && source ? (source.origin ?? `env:${wholeName}`) : null;
	return { text, generated, origin, notes };
}

export type VariableReference = { name: string; required: boolean; hasDefault: boolean };

/** Every `$VAR` / `${VAR...}` reference in a string, with whether it has a default (`-`) or is required (`?`). */
export function variableReferences(raw: string): VariableReference[] {
	const out: VariableReference[] = [];
	for (const match of raw.matchAll(TOKEN)) {
		if (match[0] === "$$") continue;
		const m = BRACED.exec(match[1] ?? match[2] ?? "");
		if (!m) continue;
		const [, name = "", , op] = m;
		out.push({ name, required: op === "?", hasDefault: op === "-" });
	}
	return out;
}

/** Splits a command string the way a POSIX shell would split words (quotes and backslashes, no expansion). */
export function splitCommand(input: string): string[] {
	const out: string[] = [];
	let current = "";
	let inWord = false;
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charAt(i);
		if (quote === "'") {
			if (ch === "'") quote = null;
			else current += ch;
		} else if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === "\\" && /["\\$`]/.test(input.charAt(i + 1))) current += input.charAt(++i);
			else current += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			inWord = true;
		} else if (ch === "\\") {
			current += input.charAt(++i);
			inWord = true;
		} else if (/\s/.test(ch)) {
			if (inWord) {
				out.push(current);
				current = "";
				inWord = false;
			}
		} else {
			current += ch;
			inWord = true;
		}
	}
	if (quote) throw new Error(`unterminated ${quote} quote in command: ${input}`);
	if (inWord) out.push(current);
	return out;
}

const DURATION_PART = /(\d+(?:\.\d+)?)(ms|us|ns|s|m|h)/g;
const UNIT_SECONDS: Record<string, number> = { ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };

/** Parses a compose duration such as `30s`, `1m30s` or `500ms` into whole seconds (rounded up). */
export function parseDurationSeconds(input: string | number): number {
	if (typeof input === "number") return Math.ceil(input);
	const text = input.trim();
	let total = 0;
	let consumed = 0;
	for (const m of text.matchAll(DURATION_PART)) {
		total += Number(m[1]) * (UNIT_SECONDS[m[2] ?? "s"] ?? 1);
		consumed += m[0].length;
	}
	if (consumed === 0 || consumed !== text.length) throw new Error(`invalid duration "${input}"`);
	return Math.ceil(total);
}
