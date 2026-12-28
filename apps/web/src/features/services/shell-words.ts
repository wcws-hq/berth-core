/**
 * Turns one line of text into the argument list of a command, the way a POSIX shell reads quotes, and back. Nothing
 * else a shell does is done here: there are no variables, globs, pipes or substitutions, because the command is run
 * without a shell. `sh -c '...'` is how a command that needs them says so.
 */

export type SplitResult = { ok: true; argv: string[] } | { ok: false; error: string };

const DOUBLE_QUOTE_ESCAPES = new Set(['"', "\\", "$", "`"]);

export function splitCommand(text: string): SplitResult {
	const argv: string[] = [];
	let word = "";
	let inWord = false;
	let i = 0;
	while (i < text.length) {
		const ch = text.charAt(i);
		if (ch === "'") {
			const end = text.indexOf("'", i + 1);
			if (end < 0) return { ok: false, error: "A single quote is not closed." };
			word += text.slice(i + 1, end);
			inWord = true;
			i = end + 1;
		} else if (ch === '"') {
			i++;
			inWord = true;
			for (;;) {
				if (i >= text.length) return { ok: false, error: "A double quote is not closed." };
				const c = text.charAt(i);
				if (c === '"') break;
				if (c === "\\" && DOUBLE_QUOTE_ESCAPES.has(text.charAt(i + 1))) {
					word += text.charAt(i + 1);
					i += 2;
				} else {
					word += c;
					i++;
				}
			}
			i++;
		} else if (ch === "\\") {
			if (i + 1 >= text.length) return { ok: false, error: "The text ends with a backslash." };
			word += text.charAt(i + 1);
			inWord = true;
			i += 2;
		} else if (/\s/.test(ch)) {
			if (inWord) argv.push(word);
			word = "";
			inWord = false;
			i++;
		} else {
			word += ch;
			inWord = true;
			i++;
		}
	}
	if (inWord) argv.push(word);
	return { ok: true, argv };
}

const PLAIN_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** One argument as text that `splitCommand` reads back unchanged. */
function quoteWord(word: string): string {
	if (word === "") return "''";
	if (PLAIN_WORD.test(word)) return word;
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

export function joinCommand(argv: readonly string[]): string {
	return argv.map(quoteWord).join(" ");
}
