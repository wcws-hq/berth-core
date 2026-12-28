import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const built: { labels: Record<string, string>; files: string[] }[] = [];

vi.mock("../src/docker", () => ({
	getDocker: () => ({
		ping: async () => undefined,
		getImage: () => ({ inspect: async () => ({ Size: 1234 }) }),
	}),
	engineBuild: async (
		_docker: unknown,
		b: { labels: Record<string, string>; context: AsyncIterable<Buffer> },
	) => {
		const chunks: Buffer[] = [];
		for await (const c of b.context) chunks.push(c);
		built.push({ labels: b.labels, files: [Buffer.concat(chunks).toString("latin1")] });
	},
	enginePush: async () => `sha256:${"b".repeat(64)}`,
}));

const { runBuild } = await import("../src/build");

const upload = {
	grantId: "g".repeat(24),
	sha256: "a".repeat(64),
	sizeBytes: 10,
	format: "zip" as const,
};
const op = (over: Record<string, unknown> = {}) =>
	({
		kind: "build.run",
		buildId: "bld_1",
		rootDir: ".",
		build: { type: "dockerfile", dockerfilePath: "Dockerfile", args: {} },
		imageRef: "localhost:5001/acme/app:r1",
		timeoutSec: 60,
		upload,
		...over,
	}) as never;

describe("upload builds", () => {
	it("builds from the directory the agent extracted and labels the image with the upload digest", async () => {
		let dest = "";
		const result = await runBuild(op(), {
			onLog: () => undefined,
			signal: new AbortController().signal,
			provideUpload: async (u, d) => {
				dest = d;
				expect(u).toEqual(upload);
				await writeFile(join(d, "Dockerfile"), "FROM scratch\nCOPY app.txt /app.txt\n");
				await writeFile(join(d, "app.txt"), "uploaded-content");
			},
		});
		expect(dest).not.toBe("");
		expect(result.imageRef).toBe(`localhost:5001/acme/app@sha256:${"b".repeat(64)}`);
		const last = built.at(-1);
		expect(last?.labels).toMatchObject({
			"wcws.io/source-upload": upload.sha256,
			"wcws.io/managed": "true",
		});
		expect(last?.files[0]).toContain("uploaded-content");
	});

	it("honours rootDir inside the upload and refuses one that escapes it", async () => {
		const provide = async (_u: unknown, d: string) => {
			await mkdir(join(d, "app"));
			await writeFile(join(d, "app", "Dockerfile"), "FROM scratch\n");
		};
		await runBuild(op({ rootDir: "app" }), {
			onLog: () => undefined,
			signal: new AbortController().signal,
			provideUpload: provide,
		});
		await expect(
			runBuild(op({ rootDir: "../outside" }), {
				onLog: () => undefined,
				signal: new AbortController().signal,
				provideUpload: provide,
			}),
		).rejects.toThrow();
	});

	it("needs an upload fetcher and surfaces its failure", async () => {
		await expect(
			runBuild(op(), { onLog: () => undefined, signal: new AbortController().signal }),
		).rejects.toThrow(/uploaded source/);
		await expect(
			runBuild(op(), {
				onLog: () => undefined,
				signal: new AbortController().signal,
				provideUpload: async () => {
					throw new Error("digest mismatch");
				},
			}),
		).rejects.toThrow();
	});
});
