import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
// vitest runs from apps/web
const script = resolve("../../scripts/check-help.mjs");
const roots: string[] = [];

const EM = "\u2014";
const EN = "\u2013";

const front = (extra: Record<string, string> = {}) =>
	[
		"---",
		...Object.entries({
			title: "A guide",
			summary: "Do the thing.",
			order: "10",
			tags: "[one, two]",
			audience: "beginner",
			...extra,
		}).map(([k, v]) => `${k}: ${v}`),
		"---",
		"",
	].join("\n");

const GOOD = `${front()}Short intro paragraph.\n\n## First\n\nText with {{app}}.\n\n\`\`\`bash\nls\n\`\`\`\n`;

/** Runs the check on a fixture. Only the files given exist, so plan problems are ignored unless asked for. */
async function check(files: Record<string, string>) {
	const root = mkdtempSync(join(tmpdir(), "wcws-help-"));
	roots.push(root);
	for (const [rel, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, rel)), { recursive: true });
		writeFileSync(join(root, rel), content);
	}
	try {
		const { stdout } = await run(process.execPath, [script, "--root", root]);
		return { code: 0, out: stdout };
	} catch (e) {
		const err = e as { code?: number; stderr?: string };
		return { code: err.code ?? 1, out: err.stderr ?? "" };
	}
}

/** The messages other than "in the plan but missing", which every fixture trips. */
const problems = (out: string) =>
	out
		.split("\n")
		.filter((l) => l.includes("  error  ") && !l.includes("in the plan but the file is missing"));

afterAll(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("check-help", () => {
	it("accepts a well formed guide", async () => {
		const { out } = await check({ "docs/help/apps/one.md": GOOD });
		expect(problems(out)).toEqual([]);
	});

	it("fails with a non-zero exit when a planned guide is missing", async () => {
		const { code, out } = await check({ "docs/help/apps/one.md": GOOD });
		expect(code).toBe(1);
		expect(out).toContain("docs/help/getting-started/welcome.md:1");
	});

	it("rejects missing or malformed front matter", async () => {
		const { out } = await check({
			"docs/help/apps/no-front.md": "Just text.\n",
			"docs/help/apps/bad-fields.md": `${front({ order: "15", tags: "[]", audience: "" })}Intro.\n`,
			"docs/help/apps/extra.md": `${front({ draft: "true" })}Intro.\n`,
		});
		const text = problems(out).join("\n");
		expect(text).toContain("apps/no-front.md:1  error  the file must start with a front matter");
		expect(text).toContain('"order" must be a positive whole number in steps of 10');
		expect(text).toContain('"tags" must be a list');
		expect(text).toContain('"audience" must be a word');
		expect(text).toContain('unknown front matter field "draft"');
	});

	it("rejects duplicate slugs and order numbers", async () => {
		const { out } = await check({
			"docs/help/apps/same.md": GOOD,
			"docs/help/operate/same.md": GOOD,
			"docs/help/apps/other.md": GOOD,
		});
		const text = problems(out).join("\n");
		expect(text).toContain('slug "same" is already used by');
		expect(text).toContain("order 10 is already used by");
	});

	it("rejects em dashes, en dashes and emoji with a line and column", async () => {
		const { out } = await check({
			"docs/help/apps/one.md": `${GOOD}\nA ${EM} B and C ${EN} D and \u{1F600}.\n`,
		});
		const text = problems(out).join("\n");
		expect(text).toContain("em dash found");
		expect(text).toContain("en dash found");
		expect(text).toContain("emoji found");
		expect(text).toMatch(/apps\/one\.md:\d+:\d+ {2}error {2}em dash/);
	});

	it("requires {{app}} instead of the typed out product name", async () => {
		const { out } = await check({
			"docs/help/apps/one.md": `${GOOD}\nBerth is great.\n\nThe WCWS tool.\n\nRun \`wcws-agent\` here.\n`,
		});
		const text = problems(out).join("\n");
		expect(text).toContain('the product name "Berth" is typed out');
		expect(text).toContain("the product name is typed out; write {{app}}");
		// code spans may name binaries
		expect(text.match(/typed out/g)?.length).toBe(2);
		const unknown = await check({ "docs/help/apps/two.md": `${GOOD}\nHello {{name}}.\n` });
		expect(problems(unknown.out).join("\n")).toContain("unknown placeholder {{name}}");
	});

	it("rejects raw HTML, H1, skipped levels, a heading first and unlabelled code blocks", async () => {
		const body = [
			"## Starts with a heading",
			"",
			"# Title",
			"",
			"Some <b>bold</b> and <https://example.com> and `<fine>`.",
			"",
			"#### Deep",
			"",
			"```",
			"no language",
			"```",
			"",
			"> Tip: not bold",
		].join("\n");
		const { out } = await check({ "docs/help/apps/one.md": `${front()}${body}\n` });
		const text = problems(out).join("\n");
		expect(text).toContain("start with a short intro paragraph");
		expect(text).toContain("H1 is not used in the body");
		expect(text).toContain("raw HTML is not supported");
		expect(text).toContain("heading level jumps from H1 to H4");
		expect(text).toContain("name the language of the code block");
		expect(text).toContain("write the callout label in bold");
		// the autolink and the code span are fine: exactly one HTML problem
		expect(text.match(/raw HTML/g)?.length).toBe(1);
	});

	it("does not mistake fenced code inside a list for prose", async () => {
		const body = "Intro.\n\n1. Run:\n   ```bash\n   echo <name>\n   # not a heading\n   ```\n";
		const { out } = await check({ "docs/help/apps/one.md": `${front()}${body}` });
		expect(problems(out)).toEqual([]);
	});

	it("checks links between guides and their anchors", async () => {
		const body = [
			"Intro.",
			"",
			"## Here",
			"",
			"[ok](./target.md#there) [planned](../getting-started/welcome.md) [self](#here)",
			"[missing](./nowhere.md) [bad anchor](./target.md#nope) [own bad](#absent)",
			"[file](notes.txt) [web](https://example.com) [console](/settings/members)",
		].join("\n");
		const { out } = await check({
			"docs/help/apps/one.md": `${front()}${body}\n`,
			"docs/help/apps/target.md": `${front({ order: "20" })}Intro.\n\n## There\n\ntext\n`,
		});
		const text = problems(out).join("\n");
		expect(text).toContain('"./nowhere.md" points to a guide that does not exist');
		expect(text).toContain(
			'"./target.md#nope" points to a heading that does not exist in apps/target',
		);
		expect(text).toContain('"#absent" points to a heading that does not exist in this guide');
		expect(text).toContain('"notes.txt" must be a guide');
		expect(text.match(/error/g)?.length).toBe(4);
	});

	it("rejects filler words and warns about softer ones", async () => {
		const { out } = await check({
			"docs/help/apps/one.md": `${GOOD}\nThis is a seamless and powerful way. Just try it.\n`,
		});
		expect(out).toContain('avoid the filler word "seamless"');
		expect(out).toContain('check the filler word "Just"');
	});

	it("rejects files outside the guide layout", async () => {
		const { out } = await check({
			"docs/help/README.md": "x",
			"docs/help/apps/Bad_Name.md": GOOD,
			"docs/help/misc/one.md": GOOD,
		});
		const text = problems(out).join("\n");
		expect(text).toContain("docs/help/README.md:1  error  guides live at");
		expect(text).toContain('slug "Bad_Name" must be lowercase kebab-case');
		expect(text).toContain('unknown section folder "misc"');
	});

	it("rejects a help-links.ts that points to a guide that does not exist", async () => {
		const { out } = await check({
			"docs/help/apps/one.md": GOOD,
			"apps/web/src/features/help/help-links.ts":
				'export const X = { a: "apps/domains-and-https", b: "apps/made-up-guide" };\n',
		});
		const text = problems(out).join("\n");
		expect(text).toContain("help-links.ts:1  error  apps/made-up-guide is not a guide");
		expect(text).not.toContain("apps/domains-and-https is not");
	});

	it("rejects dashes in the Help UI source", async () => {
		const { out } = await check({
			"docs/help/apps/one.md": GOOD,
			"apps/web/src/features/help/Thing.tsx": `export const text = "Wait ${EM} what";\n`,
		});
		expect(problems(out).join("\n")).toMatch(
			/apps\/web\/src\/features\/help\/Thing\.tsx:1:27 {2}error {2}em dash found in the Help UI/,
		);
	});
});
