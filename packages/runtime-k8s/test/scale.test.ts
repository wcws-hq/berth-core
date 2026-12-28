import { describe, expect, it } from "vitest";
import type { Ctx } from "../src/context";
import { scalePatch, scaleWorkload } from "../src/lifecycle";

const ref = {
	workloadId: "svc_1",
	orgSlug: "o",
	projectSlug: "p",
	environmentSlug: "e",
	name: "web",
};
const hooks = { onProgress: () => undefined, signal: new AbortController().signal };

describe("k8s scale", () => {
	it("the patch carries the replica count and nothing else", () => {
		expect(scalePatch(4)).toEqual({ spec: { replicas: 4 } });
	});

	it("cannot scale to zero: kubernetes nodes have no waker", async () => {
		await expect(scaleWorkload({} as Ctx, ref, 0, hooks)).rejects.toThrow(/cannot sleep/);
	});
});
