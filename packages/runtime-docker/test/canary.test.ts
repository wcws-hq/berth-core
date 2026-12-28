import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS } from "@wcws/runtime";
import type Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { splitCanary } from "../src/deploy";
import { IngressStore } from "../src/ingress-store";
import { buildTraefikDynamicConfig, renderTraefikYaml } from "../src/traefik";
import { desiredWorkload } from "./fixtures";

const ref = {
	workloadId: "svc_1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "api",
};

function container(id: string, revision: string, state = "running"): Docker.ContainerInfo {
	return {
		Id: id,
		Names: [`/${id}`],
		State: state,
		Labels: { [LABELS.revision]: revision },
	} as never;
}

describe("splitCanary", () => {
	it("separates the held canary from everything else by revision", () => {
		const all = [container("a", "rev_1"), container("b", "rev_2"), container("c", "rev_2")];
		const { canary, stable } = splitCanary(all, "rev_2");
		expect(canary.map((c) => c.Id)).toEqual(["b", "c"]);
		expect(stable.map((c) => c.Id)).toEqual(["a"]);
	});

	it("finds no canary for an unknown revision and treats every container as stable", () => {
		const { canary, stable } = splitCanary([container("a", "rev_1")], "rev_9");
		expect(canary).toEqual([]);
		expect(stable).toHaveLength(1);
	});
});

describe("canary marker", () => {
	let dir: string;
	let store: IngressStore;
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "wcws-canary-"));
		store = new IngressStore(dir);
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("is absent until a canary is held, then names its revision", async () => {
		expect(await store.readCanary(ref)).toBeNull();
		await store.writeCanary(ref, "rev_7");
		expect(await store.readCanary(ref)).toBe("rev_7");
	});

	it("is replaced by a newer canary and forgotten on removal, repeatedly", async () => {
		await store.writeCanary(ref, "rev_7");
		await store.writeCanary(ref, "rev_8");
		expect(await store.readCanary(ref)).toBe("rev_8");
		await store.removeCanary(ref);
		await store.removeCanary(ref);
		expect(await store.readCanary(ref)).toBeNull();
	});

	it("never puts the marker where the proxy reads its routing files", async () => {
		await store.ensure();
		await store.writeCanary(ref, "rev_7");
		expect(await readdir(store.dynamicDir)).toEqual([]);
	});
});

describe("weight rewrite", () => {
	it("renders every step as a complete replacement file with the same routers", () => {
		const desired = desiredWorkload({
			spec: { domains: [{ host: "a.localhost", port: 8080, path: "/", https: false }] },
		});
		const input = {
			ref,
			domains: desired.spec.domains,
			httpsPort: 443,
			acme: false,
		};
		const render = (percent: number) =>
			buildTraefikDynamicConfig({
				...input,
				targets: {
					kind: "canary",
					stable: ["old"],
					canary: ["new"],
					canaryPercent: percent,
					stableRevisionId: "rev_1",
					canaryRevisionId: "rev_2",
				},
			});
		const routers = (percent: number) => Object.keys(render(percent).http.routers);
		expect(routers(5)).toEqual(routers(50));
		expect(renderTraefikYaml(render(5))).not.toBe(renderTraefikYaml(render(50)));
		expect(renderTraefikYaml(render(50))).toContain("weight: 50");
	});
});
