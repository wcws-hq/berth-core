const PLAIN = /^[A-Za-z0-9_/.][A-Za-z0-9_./:@+=-]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|y|n|~)$/i;

function scalar(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "string") {
		const bare = PLAIN.test(value) && !RESERVED.test(value) && Number.isNaN(Number(value));
		return bare ? value : JSON.stringify(value);
	}
	return String(value);
}

const isContainer = (v: unknown): v is object => typeof v === "object" && v !== null;
const isEmpty = (v: object): boolean =>
	Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0;

function inline(value: unknown): string {
	if (isContainer(value)) return Array.isArray(value) ? "[]" : "{}";
	return scalar(value);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to detect them
const UNSAFE_FOR_BLOCK = /[\u0000-\u0008\u000b-\u001f\u007f\r]|^[ \t]/;

/** Multi-line text (a config file) as a literal block, so it reads like the file. Null when it would not round-trip. */
function literalBlock(text: string, pad: string): string[] | null {
	if (!text.includes("\n") || UNSAFE_FOR_BLOCK.test(text)) return null;
	const trailing = text.length - text.replace(/\n+$/, "").length;
	const indicator = trailing === 0 ? "|-" : trailing === 1 ? "|" : "|+";
	const body = trailing === 0 ? text : text.slice(0, -1);
	return [indicator, ...body.split("\n").map((line) => (line === "" ? "" : `${pad}${line}`))];
}

function block(value: object, pad: string): string[] {
	if (Array.isArray(value)) {
		return value.flatMap((item: unknown) => {
			if (!isContainer(item) || isEmpty(item)) return [`${pad}- ${inline(item)}`];
			const [head = "", ...tail] = block(item, `${pad}  `);
			return [`${pad}- ${head.slice(pad.length + 2)}`, ...tail];
		});
	}
	return Object.entries(value)
		.filter(([, v]) => v !== undefined)
		.flatMap(([k, v]) => {
			const key = PLAIN.test(k) && !RESERVED.test(k) ? k : JSON.stringify(k);
			if (isContainer(v) && !isEmpty(v)) return [`${pad}${key}:`, ...block(v, `${pad}  `)];
			const literal = typeof v === "string" ? literalBlock(v, `${pad}  `) : null;
			if (literal) {
				const [indicator = "|-", ...lines] = literal;
				return [`${pad}${key}: ${indicator}`, ...lines];
			}
			return [`${pad}${key}: ${inline(v)}`];
		});
}

/** Block-style YAML for plain JSON data (the spec preview). Strings are quoted whenever a bare scalar could be misread. */
export function toYaml(value: unknown): string {
	if (!isContainer(value) || isEmpty(value)) return `${inline(value)}\n`;
	return `${block(value, "").join("\n")}\n`;
}
