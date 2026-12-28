/** Small regex scanners for the languages Berth shows (configs, shell, Dockerfiles, snippets). */

export type TokenKind = "plain" | "string" | "number" | "variable" | "keyword" | "key" | "comment";

export interface Token {
	text: string;
	kind: TokenKind;
}

type Language = "json" | "yaml" | "bash" | "dockerfile" | "ts";

interface Rule {
	kind: TokenKind;
	re: RegExp;
}

const BASH_KEYWORDS =
	"if|then|else|elif|fi|for|while|until|do|done|case|esac|in|function|export|local|return|set|unset|source|exit|trap";
const TS_KEYWORDS =
	"const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|implements|interface|type|enum|import|export|from|as|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|void|null|undefined|true|false|this|readonly|public|private|protected|static|satisfies|keyof";
const DOCKER_INSTRUCTIONS =
	"FROM|RUN|CMD|LABEL|MAINTAINER|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL";

const SHELL_STRINGS = String.raw`"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?`;
const SHELL_VAR = String.raw`\$(?:\{[^}\n]*\}?|\w+|[@#?$!*-])`;

const RULES: Record<Language, Rule[]> = {
	json: [
		{ kind: "key", re: /"(?:[^"\\\n]|\\.)*"(?=[ \t]*:)/y },
		{ kind: "string", re: /"(?:[^"\\\n]|\\.)*"?/y },
		{ kind: "number", re: /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y },
		{ kind: "keyword", re: /\b(?:true|false|null)\b/y },
	],
	yaml: [
		{ kind: "comment", re: /(?<![^\s])#.*/y },
		{ kind: "key", re: /(?:"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[\w.\-/]+)(?=[ \t]*:(?:[ \t]|$))/my },
		{ kind: "string", re: /"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?/y },
		{
			kind: "number",
			re: /(?<=(?:^|:[ \t]|-[ \t]|[[,])[ \t]*)-?\d+(?:\.\d+)?(?=[ \t]*(?:[,\]#]|$))/my,
		},
		{ kind: "keyword", re: /(?<![\w.\-/])(?:true|false|null|yes|no|on|off)(?![\w.\-/])/y },
		{ kind: "plain", re: /[\w.\-/]+/y },
	],
	bash: [
		{ kind: "comment", re: /(?<![^\s])#.*/y },
		{ kind: "string", re: new RegExp(SHELL_STRINGS, "y") },
		{ kind: "variable", re: new RegExp(SHELL_VAR, "y") },
		{
			kind: "keyword",
			re: new RegExp(String.raw`(?<![\w.\-/])(?:${BASH_KEYWORDS})(?![\w.\-/])`, "y"),
		},
		{ kind: "number", re: /(?<![\w.\-/:])\d+(?:\.\d+)?(?![\w.\-/])/y },
		{ kind: "plain", re: /[\w.\-/]+/y },
	],
	dockerfile: [
		{ kind: "comment", re: /(?<=^[ \t]*)#.*/my },
		{
			kind: "keyword",
			re: new RegExp(`(?<=^[ \\t]*)(?:${DOCKER_INSTRUCTIONS})(?![\\w.\\-/])`, "iym"),
		},
		{ kind: "keyword", re: /(?<=\bFROM\s+\S+\s+)AS(?![\w.\-/])/y },
		{ kind: "string", re: new RegExp(SHELL_STRINGS, "y") },
		{ kind: "variable", re: new RegExp(SHELL_VAR, "y") },
		{ kind: "number", re: /(?<![\w.\-/:])\d+(?:\.\d+)?(?![\w.\-/])/y },
		{ kind: "plain", re: /[\w.\-/]+/y },
	],
	ts: [
		{ kind: "comment", re: /\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/y },
		{ kind: "string", re: /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\[\s\S])*`?/y },
		{
			kind: "number",
			re: /(?<![\w$])(?:0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?n?)(?![\w$])/y,
		},
		{ kind: "keyword", re: new RegExp(String.raw`(?<![\w$.])(?:${TS_KEYWORDS})(?![\w$])`, "y") },
		{ kind: "plain", re: /[\w$]+/y },
	],
};

const ALIASES: Record<string, Language> = {
	json: "json",
	jsonc: "json",
	yaml: "yaml",
	yml: "yaml",
	bash: "bash",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	dockerfile: "dockerfile",
	docker: "dockerfile",
	ts: "ts",
	tsx: "ts",
	typescript: "ts",
	js: "ts",
	jsx: "ts",
	javascript: "ts",
};

/** Beyond this the scan is skipped; huge payloads should not block the main thread. */
const MAX_HIGHLIGHT_CHARS = 100_000;

function resolveLanguage(language: string | undefined): Language | undefined {
	return language === undefined ? undefined : ALIASES[language.toLowerCase()];
}

export function tokenize(code: string, language: string | undefined): Token[] {
	const lang = resolveLanguage(language);
	if (lang === undefined || code.length > MAX_HIGHLIGHT_CHARS)
		return [{ text: code, kind: "plain" }];
	const rules = RULES[lang];
	const tokens: Token[] = [];
	const push = (text: string, kind: TokenKind) => {
		const last = tokens[tokens.length - 1];
		if (last !== undefined && last.kind === kind && kind === "plain") last.text += text;
		else tokens.push({ text, kind });
	};

	let pos = 0;
	while (pos < code.length) {
		let matched = false;
		for (const rule of rules) {
			rule.re.lastIndex = pos;
			const m = rule.re.exec(code);
			if (m !== null && m[0].length > 0) {
				push(m[0], rule.kind);
				pos += m[0].length;
				matched = true;
				break;
			}
		}
		if (!matched) {
			push(code[pos] ?? "", "plain");
			pos += 1;
		}
	}
	return tokens;
}

/** Splits tokens at newlines so each returned array is one display line. */
export function tokensToLines(tokens: readonly Token[]): Token[][] {
	const lines: Token[][] = [[]];
	for (const token of tokens) {
		const parts = token.text.split("\n");
		parts.forEach((part, i) => {
			if (i > 0) lines.push([]);
			if (part !== "") lines[lines.length - 1]?.push({ text: part, kind: token.kind });
		});
	}
	return lines;
}
