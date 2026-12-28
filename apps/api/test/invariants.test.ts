import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../../../scripts/check-invariants.mjs", import.meta.url));
const roots: string[] = [];

async function check(files: Record<string, string>): Promise<{ code: number; out: string }> {
	const root = mkdtempSync(join(tmpdir(), "wcws-invariants-"));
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

afterAll(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe("check-invariants", () => {
	it("passes clean code, including regex .exec() and comments that mention banned things", async () => {
		const result = await check({
			"packages/a/src/ok.ts": [
				'import { execFile } from "node:child_process";',
				"// never use exec( or console.log or docker.sock here",
				"const m = /x/.exec(input);",
				'execFile("git", ["clone", url]);',
				'log.info("hello");',
			].join("\n"),
		});
		expect(result.code).toBe(0);
		expect(result.out).toContain("invariants: ok");
	});

	it("flags exec/execSync from child_process in every import style", async () => {
		const result = await check({
			"packages/a/src/named.ts": [
				'import { exec } from "node:child_process";',
				"exec(`ls $" + "{dir}`);",
			].join("\n"),
			"packages/a/src/sync.ts": 'import { execSync as run } from "child_process";\nrun("ls");',
			"packages/a/src/ns.ts": 'import * as cp from "node:child_process";\ncp.exec("ls");',
			"apps/b/src/req.cjs": 'const cp = require("child_process");\ncp.execSync("ls");',
		});
		expect(result.code).toBe(1);
		for (const f of ["named.ts", "sync.ts", "ns.ts", "req.cjs"]) expect(result.out).toContain(f);
	});

	it("flags shell: true and sh -c", async () => {
		const result = await check({
			"packages/a/src/shell.ts":
				'import { spawn } from "node:child_process";\nspawn("ls", [], { shell: true });',
			"packages/a/src/sh.ts": 'spawn("sh", ["-c", cmd]);\nconst argv = ["bash", "-c", cmd];',
			"packages/a/src/str.ts": 'const cmd = "sh -c \\"echo hi\\"";',
		});
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/shell\.ts:2/);
		expect(result.out).toMatch(/sh\.ts:2/);
		expect(result.out).toMatch(/str\.ts:1/);
	});

	it("flags docker.sock outside the allow-listed files, and console.* outside CLI entry files", async () => {
		const result = await check({
			"packages/a/src/mount.ts": 'const v = "/var/run/docker.sock:/var/run/docker.sock";',
			"packages/a/src/log.ts": 'console.log("oops");',
			"apps/cli/src/main.ts": 'console.log("cli output is fine");',
			"packages/shared/src/policy.ts": 'const forbidden = "docker.sock";',
		});
		expect(result.code).toBe(1);
		expect(result.out).toMatch(/mount\.ts:1.*docker-sock/);
		expect(result.out).toMatch(/log\.ts:1.*console/);
		expect(result.out).not.toContain("main.ts");
		expect(result.out).not.toContain("policy.ts");
	});

	it("ignores test files, node_modules and vendor code", async () => {
		const result = await check({
			"packages/a/src/x.test.ts": 'console.log("fine in tests"); const s = "docker.sock";',
			"packages/a/test/helper.ts": 'import { exec } from "child_process"; exec("ls");',
			"packages/a/node_modules/dep/index.js": 'console.log("dep");',
			"packages/a/vendor/lib.js": 'console.log("vendored");',
		});
		expect(result.code).toBe(0);
	});

	it("fails when a workspace package disagrees with the root version, and passes when they match", async () => {
		const files = (version: string) => ({
			"package.json": JSON.stringify({ name: "root", version: "1.2.3" }),
			"apps/a/package.json": JSON.stringify({ name: "a", version }),
			"apps/a/src/x.ts": "export const x = 1;",
		});
		const bad = await check(files("1.2.4"));
		expect(bad.code).toBe(1);
		expect(bad.out).toMatch(/apps\/a\/package\.json:1\s+\[version\].*1\.2\.4.*1\.2\.3/);
		expect((await check(files("1.2.3"))).code).toBe(0);
	});

	it("passes on this repository's own sources (apps/api, apps/cli, packages/db)", async () => {
		const repo = fileURLToPath(new URL("../../..", import.meta.url));
		const { stdout } = await run(process.execPath, [script, "--root", repo]).catch(
			(e: { stderr?: string }) => ({ stdout: e.stderr ?? "" }),
		);
		for (const dir of ["apps/api/", "apps/cli/", "packages/db/"]) expect(stdout).not.toContain(dir);
	});
});
