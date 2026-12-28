import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CodeBlock } from "./code-block";
import { type Token, tokenize, tokensToLines } from "./code-block-model";
import { TooltipProvider } from "./tooltip";

const kinds = (code: string, language: string) =>
	tokenize(code, language)
		.filter((t) => t.kind !== "plain")
		.map((t) => [t.kind, t.text]);

const joined = (tokens: Token[]) => tokens.map((t) => t.text).join("");

describe("tokenize", () => {
	it("is lossless for every supported language", () => {
		const samples: Record<string, string> = {
			json: '{ "a": [1, -2.5e3, true, null], "b": "x\\"y" }\n',
			yaml: "# c\nname: web # trailing\nports:\n  - 8080\nenv: 'x'\n",
			bash: "export A=\"$HOME/x\" # hi\nif [ -f ${B} ]; then echo 'a b'; fi\n",
			dockerfile: "FROM node:22 AS build\nRUN echo $A && \\\n  pnpm install\n# done\n",
			ts: "const a: number = 0x1f; // c\n/* multi\nline */ const s = `t${1}`;",
		};
		for (const [lang, code] of Object.entries(samples))
			expect(joined(tokenize(code, lang))).toBe(code);
	});

	it("falls back to a single plain token for unknown languages and huge input", () => {
		expect(tokenize("a: b", "cobol")).toEqual([{ text: "a: b", kind: "plain" }]);
		expect(tokenize("a: b", undefined)).toEqual([{ text: "a: b", kind: "plain" }]);
		expect(tokenize("1".repeat(100_001), "json")).toHaveLength(1);
	});

	it("json: keys, strings, numbers, literals", () => {
		expect(kinds('{"port": 8080, "host": "db", "tls": true, "x": null}', "json")).toEqual([
			["key", '"port"'],
			["number", "8080"],
			["key", '"host"'],
			["string", '"db"'],
			["key", '"tls"'],
			["keyword", "true"],
			["key", '"x"'],
			["keyword", "null"],
		]);
	});

	it("json: a colon inside a string does not make it a key; an unterminated string does not hang", () => {
		expect(kinds('"a: b"', "json")).toEqual([["string", '"a: b"']]);
		expect(kinds('"open', "json")).toEqual([["string", '"open']]);
	});

	it("yaml: keys, comments, scalars; digits inside words stay plain", () => {
		expect(
			kinds("replicas: 3 # scale\nimage: nginx:1.27\nlist:\n  - true\n  - 'a'", "yaml"),
		).toEqual([
			["key", "replicas"],
			["number", "3"],
			["comment", "# scale"],
			["key", "image"],
			["key", "list"],
			["keyword", "true"],
			["string", "'a'"],
		]);
	});

	it("yaml: a hash inside a word is not a comment", () => {
		expect(kinds("url: http://x/#frag", "yaml")).toEqual([["key", "url"]]);
	});

	it("bash: comments, variables, strings, keywords, but not substrings of words", () => {
		expect(kinds('if true; then echo "$HOME" # note', "bash")).toEqual([
			["keyword", "if"],
			["keyword", "then"],
			["string", '"$HOME"'],
			["comment", "# note"],
		]);
		expect(kinds("echo ${NAME:-x} $1 notif done_it", "bash")).toEqual([
			["variable", "${NAME:-x}"],
			["variable", "$1"],
		]);
	});

	it("dockerfile: instructions only at line start, AS after FROM, comments", () => {
		expect(kinds("# base\nFROM node:22 AS build\nRUN echo FROM $X", "dockerfile")).toEqual([
			["comment", "# base"],
			["keyword", "FROM"],
			["keyword", "AS"],
			["keyword", "RUN"],
			["variable", "$X"],
		]);
	});

	it("ts: keywords, strings, numbers, line and block comments", () => {
		expect(kinds("const n = 42; // hi\nreturn x.default /* c */", "ts")).toEqual([
			["keyword", "const"],
			["number", "42"],
			["comment", "// hi"],
			["keyword", "return"],
			["comment", "/* c */"],
		]);
		expect(kinds("const url = 'http://a/b'; let y1 = 5", "ts")).toEqual([
			["keyword", "const"],
			["string", "'http://a/b'"],
			["keyword", "let"],
			["number", "5"],
		]);
	});

	it("resolves language aliases", () => {
		expect(kinds("a: 1", "YML")).toEqual(kinds("a: 1", "yaml"));
		expect(kinds("echo $A", "sh")).toEqual(kinds("echo $A", "bash"));
	});
});

describe("tokensToLines", () => {
	it("splits multi-line tokens and preserves blank lines", () => {
		const lines = tokensToLines([
			{ text: "a\n\n", kind: "plain" },
			{ text: "/* x\ny */", kind: "comment" },
		]);
		expect(lines.map((l) => l.map((t) => t.text).join(""))).toEqual(["a", "", "/* x", "y */"]);
		expect(lines[2]?.[0]?.kind).toBe("comment");
	});
});

function renderBlock(props: Parameters<typeof CodeBlock>[0]) {
	return render(
		<TooltipProvider>
			<CodeBlock {...props} />
		</TooltipProvider>,
	);
}

describe("CodeBlock", () => {
	it("renders exact text, header label and a copy button", () => {
		const code = "name: web\nports:\n  - 8080";
		const { container } = renderBlock({ code, language: "yaml", title: "compose.yaml" });
		expect(container.querySelector("pre")?.textContent).toBe(code);
		expect(screen.getByText("compose.yaml")).toBeTruthy();
		expect(screen.getByText("yaml")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
	});

	it("normalises CRLF and drops one trailing newline", () => {
		const { container } = renderBlock({ code: "a\r\nb\n", language: "bash" });
		expect(container.querySelector("pre")?.textContent).toBe("a\nb");
	});

	it("omits the copy button when copy is false, and the header when nothing labels it", () => {
		const { container } = renderBlock({ code: "x", copy: false });
		expect(screen.queryByRole("button")).toBeNull();
		expect(container.querySelector(".eyebrow")).toBeNull();
	});

	it("floats the copy button over the body when there is no header", () => {
		renderBlock({ code: "x" });
		expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
	});

	it("shows non-selectable line numbers matching the line count, with and without wrap", () => {
		for (const wrap of [false, true]) {
			const { container, unmount } = renderBlock({ code: "a\nb\nc", lineNumbers: true, wrap });
			const gutters = Array.from(container.querySelectorAll("[aria-hidden]")).map(
				(g) => g.textContent,
			);
			expect(gutters.join("")).toBe("123");
			for (const g of container.querySelectorAll("[aria-hidden]"))
				expect(g.className).toContain("select-none");
			unmount();
		}
	});

	it("never injects markup from the code", () => {
		const { container } = renderBlock({ code: '<img src=x onerror="alert(1)">', language: "ts" });
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("pre")?.textContent).toBe('<img src=x onerror="alert(1)">');
	});

	it("applies maxHeight to the scroll region", () => {
		renderBlock({ code: "x", maxHeight: 120, title: "t" });
		expect((screen.getByRole("region", { name: "t" }) as HTMLElement).style.maxHeight).toBe(
			"120px",
		);
	});
});
