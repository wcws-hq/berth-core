import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppError } from "@wcws/shared";
import { extract } from "tar-fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { packContext, packFiles, planContext, readDockerIgnore } from "../src/context";

let root: string;
beforeEach(async () => {
	root = await realpath(await mkdtemp(path.join(os.tmpdir(), "wcws-ctx-test-")));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function put(rel: string, content = "x"): Promise<void> {
	const abs = path.join(root, rel);
	await mkdir(path.dirname(abs), { recursive: true });
	await writeFile(abs, content);
}

async function plan(always: string[] = [], start = root) {
	const ignore = await readDockerIgnore(root);
	return planContext({ root, start, ignore, always });
}

async function unpack(stream: NodeJS.ReadableStream): Promise<string> {
	const dest = await mkdtemp(path.join(os.tmpdir(), "wcws-unpack-"));
	const sink = extract(dest);
	await new Promise<void>((resolve, reject) => {
		sink.once("finish", resolve);
		sink.once("error", reject);
		stream.once("error", reject);
		stream.pipe(sink);
	});
	return dest;
}

async function listAll(dir: string, base = dir): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const abs = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			const inner = await listAll(abs, base);
			out.push(...(inner.length === 0 ? [`${path.relative(base, abs)}/`] : inner));
		} else out.push(path.relative(base, abs));
	}
	return out.sort();
}

describe("planContext and .dockerignore", () => {
	it("includes everything when there is no .dockerignore", async () => {
		await put("Dockerfile");
		await put("src/app.js");
		expect((await plan()).entries).toEqual(["Dockerfile", "src/app.js"]);
	});

	it("applies patterns with Docker semantics: root anchored, nested, globs", async () => {
		await put(
			".dockerignore",
			["node_modules", "*.log", "/secret.txt", "**/tmp", "docs/*.md"].join("\n"),
		);
		await put("Dockerfile");
		await put("node_modules/lib/index.js");
		await put("debug.log");
		await put("sub/debug.log");
		await put("secret.txt");
		await put("sub/secret.txt");
		await put("a/b/tmp/file");
		await put("docs/a.md");
		await put("docs/deep/a.md");
		await put("src/node_modules/x.js");
		const { entries } = await plan();
		expect(entries).toEqual([
			".dockerignore",
			"Dockerfile",
			"a/b", // only `tmp` was ignored; the now empty directory itself is not
			"docs/deep/a.md",
			"src/node_modules/x.js",
			"sub/debug.log",
			"sub/secret.txt",
		]);
	});

	it("honours negation by descending into ignored directories", async () => {
		await put(
			".dockerignore",
			["node_modules", "!node_modules/keep.txt", "docs/*.md", "!docs/README.md"].join("\n"),
		);
		await put("node_modules/drop.js");
		await put("node_modules/keep.txt");
		await put("docs/a.md");
		await put("docs/README.md");
		const { entries } = await plan();
		expect(entries).toEqual([".dockerignore", "docs/README.md", "node_modules/keep.txt"]);
	});

	it("never ships a .git directory or file at any depth", async () => {
		await put(".git/config");
		await put("vendor/lib/.git/HEAD");
		await put("vendor/gitlink/.git", "gitdir: ../../.git/modules/x");
		await put("vendor/lib/code.js");
		const { entries } = await plan();
		// vendor/gitlink is left as an empty directory: its only content was .git
		expect(entries).toEqual(["vendor/gitlink", "vendor/lib/code.js"]);
	});

	it("always includes the Dockerfile and .dockerignore even when ignored", async () => {
		await put(".dockerignore", ["Dockerfile*", "build"].join("\n"));
		await put("build/Dockerfile.prod");
		await put("build/other.txt");
		await put("README.md");
		const { entries } = await plan(["build/Dockerfile.prod", ".dockerignore"]);
		expect(entries).toEqual([".dockerignore", "README.md", "build/Dockerfile.prod"]);
	});

	it("forces whole directories on request (generated nixpacks assets)", async () => {
		await put(".dockerignore", ".*");
		await put(".nixpacks/Dockerfile");
		await put(".nixpacks/plan.nix");
		await put(".hidden");
		await put("app.js");
		const { entries } = await plan([".nixpacks"]);
		expect(entries).toEqual([".nixpacks/Dockerfile", ".nixpacks/plan.nix", "app.js"]);
	});

	it("keeps empty directories and symlinks as entries", async () => {
		await mkdir(path.join(root, "empty"));
		await put("real.txt");
		await symlink("real.txt", path.join(root, "link"));
		const { entries } = await plan();
		expect(entries).toEqual(["empty", "link", "real.txt"]);
	});

	it("ignores a .dockerignore symlink that points outside the checkout", async () => {
		const outside = await mkdtemp(path.join(os.tmpdir(), "wcws-outside-"));
		try {
			await writeFile(path.join(outside, "ignore"), "*\n");
			await symlink(path.join(outside, "ignore"), path.join(root, ".dockerignore"));
			await put("app.js");
			const { entries } = await plan();
			expect(entries).toContain("app.js");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("is relative to the walk start when publishing a sub directory", async () => {
		await put(".dockerignore", "public/private.html");
		await put("public/index.html");
		await put("public/private.html");
		await put("outside.txt");
		const { entries } = await plan([], path.join(root, "public"));
		expect(entries).toEqual(["index.html"]);
	});

	it("enforces file count and size limits", async () => {
		await put("a");
		await put("b");
		await put("c");
		const ignore = await readDockerIgnore(root);
		const base = { root, start: root, ignore, always: [] };
		await expect(
			planContext({ ...base, limits: { maxContextFiles: 2, maxRepoBytes: 1_000_000 } }),
		).rejects.toMatchObject({ code: "POLICY_VIOLATION" });
		await expect(
			planContext({ ...base, limits: { maxContextFiles: 100, maxRepoBytes: 2 } }),
		).rejects.toBeInstanceOf(AppError);
	});
});

describe("packContext", () => {
	it("packs exactly the planned entries, world readable, without host ownership", async () => {
		await put(".dockerignore", "skip.txt");
		await put("Dockerfile", "FROM scratch\n");
		await put("keep/a.txt", "a");
		await put("skip.txt", "nope");
		await put(".git/config", "[core]");
		await mkdir(path.join(root, "empty"));
		await symlink("keep/a.txt", path.join(root, "alias"));
		const { entries } = await plan();
		const dest = await unpack(packContext({ dir: root, entries }));
		try {
			expect(await listAll(dest)).toEqual([
				".dockerignore",
				"Dockerfile",
				"alias",
				"empty/",
				"keep/a.txt",
			]);
			expect(await readFile(path.join(dest, "keep", "a.txt"), "utf8")).toBe("a");
		} finally {
			await rm(dest, { recursive: true, force: true });
		}
	});

	it("adds a prefix to planned entries and appends generated files unprefixed", async () => {
		await put("index.html", "<h1>hi</h1>");
		await put("css/site.css", "body{}");
		const { entries } = await plan();
		const dest = await unpack(
			packContext({
				dir: root,
				entries,
				prefix: "site",
				extras: [{ name: "Dockerfile", content: "FROM x\n" }],
			}),
		);
		try {
			expect(await listAll(dest)).toEqual(["Dockerfile", "site/css/site.css", "site/index.html"]);
			expect(await readFile(path.join(dest, "Dockerfile"), "utf8")).toBe("FROM x\n");
		} finally {
			await rm(dest, { recursive: true, force: true });
		}
	});

	it("builds an archive from generated files only", async () => {
		const dest = await unpack(packFiles([{ name: "Dockerfile", content: "FROM alpine\n" }]));
		try {
			expect(await listAll(dest)).toEqual(["Dockerfile"]);
		} finally {
			await rm(dest, { recursive: true, force: true });
		}
	});
});
