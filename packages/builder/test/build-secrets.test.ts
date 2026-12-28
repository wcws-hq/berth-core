import { Readable } from "node:stream";
import { OpSchema } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { engineBuild } from "../src/docker";
import { LogSink, makeScrubber } from "../src/util";

const asDocker = (fake: object): Docker => fake as unknown as Docker;

async function runWith(extra: { noCache?: boolean }): Promise<Record<string, unknown>> {
	let captured: Record<string, unknown> = {};
	const docker = asDocker({
		buildImage: async (_ctx: unknown, opts: Record<string, unknown>) => {
			captured = opts;
			return Readable.from([Buffer.from(`${JSON.stringify({ aux: { ID: "sha256:x" } })}\r\n`)]);
		},
	});
	await engineBuild(docker, {
		context: Readable.from([]),
		tag: "localhost:5001/a/b:1",
		dockerfile: "Dockerfile",
		buildArgs: {},
		labels: {},
		signal: new AbortController().signal,
		sink: new LogSink(() => {}, makeScrubber([]), 1_000_000, 1000),
		...extra,
	});
	return captured;
}

describe("noCache", () => {
	it("asks the engine to ignore cached layers only when set", async () => {
		expect((await runWith({ noCache: true })).nocache).toBe(true);
		expect("nocache" in (await runWith({}))).toBe(false);
	});

	it("is part of the signed build command, with the secret arguments", () => {
		const op = OpSchema.parse({
			kind: "build.run",
			buildId: "bld_1",
			repoUrl: "https://git.example.com/acme/shop.git",
			ref: "main",
			build: { type: "dockerfile", dockerfilePath: "Dockerfile", args: {} },
			imageRef: "localhost:5001/a/b:1",
			noCache: true,
			secretArgs: { NPM_TOKEN: "x" },
		});
		expect(op).toMatchObject({ noCache: true, secretArgs: { NPM_TOKEN: "x" } });
	});
});

describe("build secret scrubbing", () => {
	it("redacts a build secret of any length, where an ordinary secret under 4 characters stays", () => {
		const scrub = makeScrubber(["ab"], ["q9", "longer-secret-value"]);
		expect(scrub("token q9 and longer-secret-value and ab")).toBe(
			"token [redacted] and [redacted] and ab",
		);
	});

	it("redacts the longest match first so a secret inside another leaves nothing behind", () => {
		const scrub = makeScrubber([], ["abc", "abcdef"]);
		expect(scrub("x abcdef y")).toBe("x [redacted] y");
	});

	it("ignores an empty secret instead of redacting every position", () => {
		const scrub = makeScrubber([], [""]);
		expect(scrub("plain text")).toBe("plain text");
	});
});
