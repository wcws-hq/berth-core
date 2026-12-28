import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readDockerIgnore } from "../src/context";
import { generateNixpacksPlan, NIXPACKS_DOCKERFILE, NIXPACKS_TOOL_IMAGE } from "../src/nixpacks";
import { LogSink, makeScrubber } from "../src/util";

const exec = promisify(execFile);

/** Needs Docker plus access to Docker Hub and github.com (the tool image is built from a pinned release). */
async function detect(): Promise<{ available: boolean; reason: string }> {
	try {
		const docker = new Docker();
		await docker.ping();
		await exec("git", ["--version"]);
		const toolPresent = await docker
			.getImage(NIXPACKS_TOOL_IMAGE)
			.inspect()
			.then(
				() => true,
				() => false,
			);
		if (!toolPresent) {
			const res = await fetch("https://github.com/railwayapp/nixpacks/releases", {
				method: "HEAD",
				signal: AbortSignal.timeout(8000),
			});
			if (!res.ok) throw new Error(`github.com returned ${res.status}`);
		}
		return { available: true, reason: "" };
	} catch (error) {
		return { available: false, reason: error instanceof Error ? error.message : String(error) };
	}
}

const { available, reason } = await detect();
if (!available) {
	console.warn(`nixpacks integration tests skipped: ${reason}`);
}

describe.skipIf(!available)("nixpacks plan generation (Docker + network)", () => {
	const docker = new Docker();
	let work: string;

	beforeAll(async () => {
		work = await realpath(await mkdtemp(path.join(os.tmpdir(), "wcws-nixpacks-it-")));
	});

	afterAll(async () => {
		await rm(work, { recursive: true, force: true });
		const leftovers = await docker.listContainers({
			all: true,
			filters: { label: ["wcws.io/tool=nixpacks"] },
		});
		for (const c of leftovers) await docker.getContainer(c.Id).remove({ force: true });
	});

	function sink(lines: string[]) {
		return new LogSink((l) => lines.push(l), makeScrubber([]), 1_000_000, 1000);
	}

	it("detects a Node project and writes a classic-builder compatible .nixpacks plan", async () => {
		const root = path.join(work, "node-app");
		await mkdir(root);
		await writeFile(
			path.join(root, "package.json"),
			JSON.stringify({ name: "demo", version: "1.0.0", scripts: { start: "node index.js" } }),
		);
		await writeFile(path.join(root, "index.js"), "console.log('hello from nixpacks');\n");
		await writeFile(path.join(root, ".dockerignore"), "node_modules\n");
		const lines: string[] = [];

		await generateNixpacksPlan({
			docker,
			root,
			ignore: await readDockerIgnore(root),
			signal: AbortSignal.timeout(240_000),
			sink: sink(lines),
		});

		const dockerfile = await readFile(path.join(root, NIXPACKS_DOCKERFILE), "utf8");
		expect(dockerfile).toMatch(/^FROM ghcr\.io\/railwayapp\/nixpacks:/m);
		expect(dockerfile).toContain("npm run start");
		expect(dockerfile).not.toContain("--mount=");
		expect((await readdir(path.join(root, ".nixpacks"))).length).toBeGreaterThanOrEqual(2);
		expect(lines.join("\n")).toMatch(/Nixpacks v/);

		const leftovers = await docker.listContainers({
			all: true,
			filters: { label: ["wcws.io/tool=nixpacks"] },
		});
		expect(leftovers).toEqual([]);
	}, 300_000);

	it("explains when no project type can be detected", async () => {
		const root = path.join(work, "empty-app");
		await mkdir(root);
		await writeFile(path.join(root, "notes.bin"), Buffer.from([0, 1, 2, 3]));
		await expect(
			generateNixpacksPlan({
				docker,
				root,
				ignore: await readDockerIgnore(root),
				signal: AbortSignal.timeout(120_000),
				sink: sink([]),
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("could not detect"),
		});
	}, 180_000);

	it("honours cancellation while the tool runs", async () => {
		const root = path.join(work, "cancel-app");
		await mkdir(root);
		await writeFile(
			path.join(root, "package.json"),
			'{"name":"c","scripts":{"start":"node a.js"}}',
		);
		const ctl = new AbortController();
		ctl.abort(new Error("cancelled by test"));
		await expect(
			generateNixpacksPlan({
				docker,
				root,
				ignore: await readDockerIgnore(root),
				signal: ctl.signal,
				sink: sink([]),
			}),
		).rejects.toThrow("cancelled by test");
	}, 60_000);
});
