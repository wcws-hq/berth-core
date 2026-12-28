import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadKubeConfig } from "../src/client";
import { K8sRuntime } from "../src/index";

function kubeconfig(contexts: { name: string; cluster: string }[], current?: string): string {
	const clusters = [...new Set(contexts.map((c) => c.cluster))].map((name) => ({
		name,
		cluster: { server: `https://127.0.0.1:1/${name}` },
	}));
	return JSON.stringify({
		apiVersion: "v1",
		kind: "Config",
		clusters,
		users: [{ name: "u", user: { token: "t" } }],
		contexts: contexts.map((c) => ({ name: c.name, context: { cluster: c.cluster, user: "u" } })),
		...(current ? { "current-context": current } : {}),
	});
}

describe("K8sRuntime target selection", () => {
	let dir: string;
	let single: string;
	let multi: string;
	const savedEnv = { KUBECONFIG: process.env.KUBECONFIG };

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "wcws-k8s-client-"));
		single = join(dir, "single");
		multi = join(dir, "multi");
		writeFileSync(single, kubeconfig([{ name: "only", cluster: "alpha" }], "other-current"));
		writeFileSync(
			multi,
			kubeconfig(
				[
					{ name: "dev", cluster: "alpha" },
					{ name: "prod", cluster: "beta" },
				],
				"prod",
			),
		);
	});
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
		if (savedEnv.KUBECONFIG === undefined) delete process.env.KUBECONFIG;
		else process.env.KUBECONFIG = savedEnv.KUBECONFIG;
	});

	it("refuses to start without an explicit target, even when KUBECONFIG points at a valid file", async () => {
		process.env.KUBECONFIG = single;
		await expect(K8sRuntime.create({})).rejects.toThrow(
			/never falls back to the ambient kubeconfig/,
		);
		await expect(K8sRuntime.create({ context: "only" })).rejects.toThrow(/explicit target/);
	});

	it("does not combine inCluster with a kubeconfig", async () => {
		await expect(K8sRuntime.create({ inCluster: true, kubeconfigPath: single })).rejects.toThrow(
			/cannot be combined/,
		);
	});

	it("reports a missing kubeconfig file", async () => {
		await expect(K8sRuntime.create({ kubeconfigPath: join(dir, "nope") })).rejects.toThrow(
			/kubeconfig not found/,
		);
	});

	it("requires a context when the file has several, instead of trusting current-context", () => {
		expect(() => loadKubeConfig({ kubeconfigPath: multi })).toThrow(
			/2 contexts \(dev, prod\); pass context explicitly/,
		);
		expect(() => loadKubeConfig({ kubeconfigPath: multi, context: "staging" })).toThrow(
			/context staging not found.*available: dev, prod/,
		);
		const { kc, clusterName } = loadKubeConfig({ kubeconfigPath: multi, context: "dev" });
		expect(kc.getCurrentContext()).toBe("dev");
		expect(clusterName).toBe("alpha");
		expect(kc.getCurrentCluster()?.server).toBe("https://127.0.0.1:1/alpha");
	});

	it("uses the only context in a file even when current-context names something else", () => {
		const { kc } = loadKubeConfig({ kubeconfigPath: single });
		expect(kc.getCurrentContext()).toBe("only");
	});

	it("fails fast when the selected cluster is unreachable", async () => {
		await expect(K8sRuntime.create({ kubeconfigPath: single })).rejects.toThrow();
	});
});
