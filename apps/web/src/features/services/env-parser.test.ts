import { describe, expect, it } from "vitest";
import { parseDotenv } from "./env-parser";

const pairs = (text: string) => parseDotenv(text).entries.map((e) => [e.key, e.value]);

describe("parseDotenv", () => {
	it("reads plain pairs, ignoring blank lines and comments", () => {
		expect(pairs("# service config\nPORT=8080\n\nHOST=0.0.0.0\n")).toEqual([
			["PORT", "8080"],
			["HOST", "0.0.0.0"],
		]);
	});

	it("accepts export, CRLF and spaces around the key", () => {
		expect(pairs("export  A=1\r\n  B = two words  \r\n")).toEqual([
			["A", "1"],
			["B", "two words"],
		]);
	});

	it("strips trailing comments only after whitespace", () => {
		expect(pairs("A=1 # note\nB=http://x/#frag\nC=#hash")).toEqual([
			["A", "1"],
			["B", "http://x/#frag"],
			["C", ""],
		]);
	});

	it("handles double quotes with escapes and comments after the closing quote", () => {
		expect(pairs('A="line1\\nline2"  # why\nB="say \\"hi\\""\nC=""')).toEqual([
			["A", "line1\nline2"],
			["B", 'say "hi"'],
			["C", ""],
		]);
	});

	it("keeps single-quoted values literal", () => {
		expect(pairs("A='no $expansion \\n here'")).toEqual([["A", "no $expansion \\n here"]]);
	});

	it("reads quoted values that span lines, such as PEM keys", () => {
		const text = 'KEY="-----BEGIN-----\nabc\n-----END-----"\nNEXT=1';
		expect(pairs(text)).toEqual([
			["KEY", "-----BEGIN-----\nabc\n-----END-----"],
			["NEXT", "1"],
		]);
	});

	it("keeps = signs inside values", () => {
		expect(pairs("URL=postgres://u:p@h/db?sslmode=require&x=1")).toEqual([
			["URL", "postgres://u:p@h/db?sslmode=require&x=1"],
		]);
	});

	it("reports bad lines with their line numbers and keeps going", () => {
		const res = parseDotenv('GOOD=1\nnot a pair\n9BAD=2\nA="open\nB=2');
		expect(res.entries.map((e) => e.key)).toEqual(["GOOD", "B"]);
		expect(res.problems).toEqual([
			{ line: 2, message: "Expected KEY=value." },
			{ line: 3, message: '"9BAD" is not a valid variable name.' },
			{ line: 4, message: "Unterminated double quote." },
		]);
	});

	it("keeps the last value of a repeated key and lists it as a duplicate", () => {
		const res = parseDotenv("A=1\nB=2\nA=3");
		expect(res.entries).toEqual([
			{ key: "A", value: "3" },
			{ key: "B", value: "2" },
		]);
		expect(res.duplicates).toEqual(["A"]);
	});

	it("returns nothing for empty input", () => {
		expect(parseDotenv("")).toEqual({ entries: [], problems: [], duplicates: [] });
	});
});
