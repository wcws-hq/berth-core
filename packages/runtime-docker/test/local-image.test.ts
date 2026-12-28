import { isAppError, LOCAL_IMAGE_PREFIX } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { DockerRuntime } from "../src/runtime";
import { desiredWorkload } from "./fixtures";

const LOCAL = `${LOCAL_IMAGE_PREFIX}acme/shop-prod-web:r1-abcd1234`;

/** An engine that knows `present` images and records every pull, which a local image must never trigger. */
function fakeEngine(present: string[]) {
	const pulls: unknown[] = [];
	const docker = {
		getImage: (ref: string) => ({
			inspect: async () => {
				if (present.includes(ref)) return { Id: "sha256:x" };
				throw Object.assign(new Error("no such image"), { statusCode: 404 });
			},
		}),
		createImage: async (...args: unknown[]) => {
			pulls.push(args);
			throw new Error("a pull was attempted");
		},
	} as unknown as Docker;
	const runtime = new DockerRuntime({ dataDir: "/nonexistent-wcws-test", docker });
	return { pulls, runtime };
}

describe("an image built on this node", () => {
	const messages: string[] = [];
	const hooks = {
		onProgress: (m: string) => messages.push(m),
		signal: new AbortController().signal,
	};

	it("is used as it is when the engine has it, without any pull", async () => {
		const { runtime, pulls } = fakeEngine([LOCAL]);
		await runtime["ensureWorkloadImage"](desiredWorkload({ image: LOCAL }), hooks);
		expect(pulls).toEqual([]);
		expect(messages).toContain("Image ready.");
	});

	it("fails with a clear message when it is gone, and still never pulls", async () => {
		const { runtime, pulls } = fakeEngine([]);
		const err = await runtime["ensureWorkloadImage"](desiredWorkload({ image: LOCAL }), hooks).then(
			() => undefined,
			(e: unknown) => e,
		);
		if (!isAppError(err)) throw new Error(`expected an error, got ${String(err)}`);
		expect(err.message).toBe(
			"The image built on this node is no longer here. Deploy again to rebuild it.",
		);
		expect(pulls).toEqual([]);
	});

	it("does not change how other images are pulled", async () => {
		const { runtime, pulls } = fakeEngine([]);
		await expect(
			runtime["ensureWorkloadImage"](desiredWorkload({ image: "ghcr.io/acme/app:1" }), hooks),
		).rejects.toThrow();
		expect(pulls).toHaveLength(1);
	});
});
