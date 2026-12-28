import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_IMAGE_PREFIX } from "@wcws/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runBuild } from "../src/build";
import { scanContainerOptions, scanTarget } from "../src/trivy";

const IMAGE_ID = `sha256:${"c".repeat(64)}`;
const pushes: unknown[] = [];

vi.mock("../src/docker", () => ({
	getDocker: () => ({
		ping: async () => undefined,
		getImage: () => ({ inspect: async () => ({ Id: IMAGE_ID, Size: 4321 }) }),
	}),
	engineBuild: async (_docker: unknown, b: { context: AsyncIterable<Buffer> }) => {
		for await (const _chunk of b.context) {
			// drain the context like the engine does
		}
	},
	enginePush: async (_docker: unknown, push: unknown) => {
		pushes.push(push);
		return `sha256:${"b".repeat(64)}`;
	},
}));

const upload = {
	grantId: "g".repeat(24),
	sha256: "a".repeat(64),
	sizeBytes: 10,
	format: "zip" as const,
};
const LOCAL_REF = `${LOCAL_IMAGE_PREFIX}acme/shop-prod-web:r1-abcd1234`;
const op = (over: Record<string, unknown> = {}) =>
	({
		kind: "build.run",
		buildId: "bld_local",
		rootDir: ".",
		build: { type: "dockerfile", dockerfilePath: "Dockerfile", args: {} },
		imageRef: LOCAL_REF,
		localOnly: true,
		timeoutSec: 60,
		upload,
		...over,
	}) as never;

const hooks = (lines: string[] = []) => ({
	onLog: (line: string) => {
		lines.push(line);
	},
	signal: new AbortController().signal,
	provideUpload: async (_u: unknown, dir: string) => {
		await writeFile(join(dir, "Dockerfile"), "FROM scratch\n");
	},
});

describe("local-only builds", () => {
	beforeEach(() => {
		pushes.length = 0;
	});

	it("keeps the image on the node: no push, the tag as reference, the image id as digest", async () => {
		const lines: string[] = [];
		const result = await runBuild(op(), hooks(lines));
		expect(pushes).toEqual([]);
		expect(result).toEqual({ imageRef: LOCAL_REF, digest: IMAGE_ID, sizeBytes: 4321 });
		expect(lines).toContain(`Built ${LOCAL_REF} on this node (not pushed)`);
		expect(lines.some((l) => /^pushing\b/i.test(l))).toBe(false);
	});

	it("refuses registry credentials for a local build", async () => {
		const pushAuth = { server: "ghcr.io", username: "u", password: "p-p-p-p-p" };
		await expect(runBuild(op({ pushAuth }), hooks())).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(pushes).toEqual([]);
	});

	it("refuses a local build that is not named under the local prefix", async () => {
		await expect(
			runBuild(op({ imageRef: "localhost:5001/acme/app:r1" }), hooks()),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it.each([[{}], [{ localOnly: false }]])(
		"never pushes a local name when localOnly is %j",
		async (over) => {
			await expect(runBuild(op({ localOnly: undefined, ...over }), hooks())).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(pushes).toEqual([]);
		},
	);

	it("still pushes a registry build and returns the digest-pinned reference", async () => {
		const result = await runBuild(
			op({ imageRef: "registry.example.com/acme/app:r1", localOnly: undefined }),
			hooks(),
		);
		expect(pushes).toHaveLength(1);
		expect(result.imageRef).toBe(`registry.example.com/acme/app@sha256:${"b".repeat(64)}`);
	});
});

describe("scanning a local image", () => {
	it("exports the image instead of pulling it through a registry", () => {
		const target = scanTarget(LOCAL_REF);
		expect(target).toEqual({ reference: "/input/image.tar", plainHttp: false, fromArchive: true });
		const options = scanContainerOptions(target, undefined, 100);
		expect(options.Cmd).toContain("--input");
		expect(options.Cmd).not.toContain("--image-src");
		expect(options.HostConfig?.Binds).toEqual(["/input"]);
	});

	it("keeps the registry path for other images", () => {
		const options = scanContainerOptions(scanTarget("ghcr.io/acme/app:1"), undefined, 100);
		expect(options.Cmd).toContain("--image-src");
		expect(options.Cmd).not.toContain("--input");
	});
});
