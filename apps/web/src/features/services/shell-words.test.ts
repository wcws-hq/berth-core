import { describe, expect, it } from "vitest";
import { joinCommand, splitCommand } from "./shell-words";

const split = (text: string): string[] => {
	const r = splitCommand(text);
	if (!r.ok) throw new Error(r.error);
	return r.argv;
};

describe("splitCommand", () => {
	it("splits on whitespace and ignores extra spaces", () => {
		expect(split("npx prisma  db   push")).toEqual(["npx", "prisma", "db", "push"]);
		expect(split("  npm run migrate  ")).toEqual(["npm", "run", "migrate"]);
		expect(split("")).toEqual([]);
		expect(split("   ")).toEqual([]);
	});

	it("keeps quoted text together and removes the quotes", () => {
		expect(split(`sh -c "npx prisma migrate deploy && node seed.js"`)).toEqual([
			"sh",
			"-c",
			"npx prisma migrate deploy && node seed.js",
		]);
		expect(split(`echo 'a  b' c`)).toEqual(["echo", "a  b", "c"]);
		expect(split(`a"b c"d`)).toEqual(["ab cd"]);
	});

	it("reads backslash escapes outside quotes and inside double quotes only for the special characters", () => {
		expect(split(String.raw`echo a\ b`)).toEqual(["echo", "a b"]);
		expect(split(String.raw`echo "say \"hi\" \$HOME \\ \n"`)).toEqual([
			"echo",
			String.raw`say "hi" $HOME \ \n`,
		]);
		expect(split(String.raw`echo 'a\b'`)).toEqual(["echo", String.raw`a\b`]);
	});

	it("keeps an empty quoted argument and does not expand variables", () => {
		expect(split(`cmd "" ''`)).toEqual(["cmd", "", ""]);
		expect(split("echo $HOME *.js")).toEqual(["echo", "$HOME", "*.js"]);
	});

	it("reports a quote that is not closed and a trailing backslash", () => {
		expect(splitCommand(`echo "oops`)).toEqual({
			ok: false,
			error: "A double quote is not closed.",
		});
		expect(splitCommand(`echo 'oops`)).toEqual({
			ok: false,
			error: "A single quote is not closed.",
		});
		expect(splitCommand("echo oops\\")).toEqual({
			ok: false,
			error: "The text ends with a backslash.",
		});
	});
});

describe("joinCommand", () => {
	it("writes plain words as they are and quotes the rest", () => {
		expect(joinCommand(["npx", "prisma", "db", "push"])).toBe("npx prisma db push");
		expect(joinCommand(["sh", "-c", "a && b"])).toBe("sh -c 'a && b'");
		expect(joinCommand(["echo", ""])).toBe("echo ''");
	});

	it("reads back as the same list, whatever the characters", () => {
		const lists = [
			["npx", "prisma", "db", "push", "--skip-generate"],
			["sh", "-c", `echo "it's $HOME" && ls *.js`],
			["a b", "", "tab\there", "back\\slash", `q'uote`, `"double"`],
			["--url=postgres://u:p@h:5432/db?x=1&y=2"],
		];
		for (const argv of lists) expect(split(joinCommand(argv))).toEqual(argv);
	});
});
