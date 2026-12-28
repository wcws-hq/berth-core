import { LABELS, scopeName } from "@wcws/runtime";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { K8sRuntime } from "../src/index";
import {
	adminApi,
	clusterAvailable,
	createRuntime,
	deleteScope,
	desiredWorkload,
	eventually,
	hooks,
	hostFor,
	newScope,
	sampleDuring,
	suiteTitle,
	whoamiName,
} from "./helpers";

const BAD_IMAGE = "traefik/whoami:v0.0.0-does-not-exist";

describe.skipIf(!clusterAvailable)(suiteTitle("deployment strategies on kind"), () => {
	const scope = newScope();
	const ns = scopeName(scope);
	const api = adminApi();
	let rt: K8sRuntime;

	const spec = (host: string, type: string, extra: Record<string, unknown> = {}) => ({
		domains: [{ host, port: 8080, https: false }],
		strategy: { type, canaryPercent: 50, healthGateSec: 8, autoRollback: true },
		...extra,
	});

	const deploymentNames = async (name: string) =>
		(await api.list("Deployment", { namespace: ns, labelSelector: `${LABELS.name}=${name}` }))
			.map((d) => d.metadata?.name)
			.sort();

	beforeAll(async () => {
		rt = await createRuntime();
		await rt.prepare({ httpPort: 80, httpsPort: 443 });
	});
	afterAll(async () => {
		await deleteScope(scope);
	});

	it("rolling: replaces the revision with no failed requests", async () => {
		const host = hostFor(scope, "roll");
		const v1 = desiredWorkload(scope, "roll", {
			spec: { ...spec(host, "rolling"), env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: "v1" } },
		});
		await rt.apply(v1, hooks().hooks);
		await eventually(async () => (await whoamiName(host)) === "v1", { what: "v1 reachable" });

		const v2 = desiredWorkload(scope, "roll", {
			spec: {
				...spec(host, "rolling"),
				replicas: 2,
				env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: "v2" },
			},
		});
		const sampled = await sampleDuring(host, () => rt.apply(v2, hooks().hooks));
		expect(sampled.result.phase).toBe("running");
		expect(sampled.result.readyReplicas).toBe(2);
		expect(sampled.failures).toEqual([]);
		expect(sampled.names.get("v1")).toBeGreaterThan(0);
		// Traefik batches provider updates, so the last old endpoint may answer for a moment.
		await eventually(async () => (await whoamiName(host)) === "v2", { what: "v2 serving" });
		expect((await rt.status([v2]))[0]?.revisionId).toBe(v2.revisionId);
		expect(await deploymentNames("roll")).toEqual(["roll"]);
	});

	it("failed rolling rollout rolls back to the previous revision and explains why", async () => {
		const host = hostFor(scope, "rollfail");
		const good = desiredWorkload(scope, "rollfail", {
			spec: {
				...spec(host, "rolling"),
				env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: "stable" },
			},
		});
		await rt.apply(good, hooks().hooks);
		await eventually(async () => (await whoamiName(host)) === "stable", {
			what: "stable reachable",
		});

		const bad = desiredWorkload(scope, "rollfail", {
			image: BAD_IMAGE,
			spec: spec(host, "rolling"),
		});
		const progress = hooks();
		const sampled = await sampleDuring(host, async () => {
			try {
				await rt.apply(bad, progress.hooks);
				return undefined;
			} catch (e) {
				return e instanceof Error ? e : new Error(String(e));
			}
		});
		const error = sampled.result;
		expect(error).toBeInstanceOf(Error);
		expect(error?.message).toMatch(/ImagePullBackOff|ErrImagePull/);
		expect(error?.message).toContain(bad.revisionId);
		expect(error?.message).toContain(`Rolled back to revision ${good.revisionId}`);
		// The old pods were never removed, so users saw no outage during the failed attempt.
		expect(sampled.failures).toEqual([]);
		expect(sampled.names.get("stable")).toBeGreaterThan(0);

		const dep = await api.get("Deployment", "rollfail", ns);
		expect(dep?.spec?.template.spec?.containers[0]?.image).toBe(good.image);
		expect(dep?.metadata?.annotations?.["wcws.io/revision-id"]).toBe(good.revisionId);
		const [status] = await rt.status([good]);
		expect(status?.phase).toBe("running");
		expect(status?.revisionId).toBe(good.revisionId);
		expect(await whoamiName(host)).toBe("stable");
	});

	it("failed first deploy is removed when autoRollback is on and kept for inspection when it is off", async () => {
		const host = hostFor(scope, "first");
		const bad = desiredWorkload(scope, "firstfail", {
			image: BAD_IMAGE,
			spec: spec(host, "rolling"),
		});
		await expect(rt.apply(bad, hooks().hooks)).rejects.toThrow(/no earlier revision to restore/);
		expect(await api.get("Deployment", "firstfail", ns)).toBeUndefined();

		const kept = desiredWorkload(scope, "firstkeep", {
			image: BAD_IMAGE,
			spec: { ...spec(host, "rolling"), strategy: { type: "rolling", autoRollback: false } },
		});
		await expect(rt.apply(kept, hooks().hooks)).rejects.toThrow(/autoRollback is disabled/);
		expect(await api.get("Deployment", "firstkeep", ns)).toBeDefined();
		const [status] = await rt.status([kept]);
		expect(status?.phase).toBe("failed");
		expect(status?.message).toMatch(/ImagePullBackOff|ErrImagePull/);
	});

	it("blue/green: starts the new set beside the old, switches the Service, then removes the old", async () => {
		const host = hostFor(scope, "bg");
		const env = (n: string) => ({ WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: n });
		const v1 = desiredWorkload(scope, "bg", {
			spec: { ...spec(host, "bluegreen"), env: env("blue1") },
		});
		await rt.apply(v1, hooks().hooks);
		expect(await deploymentNames("bg")).toEqual(["bg-blue"]);
		await eventually(async () => (await whoamiName(host)) === "blue1", {
			what: "first color reachable",
		});

		const v2 = desiredWorkload(scope, "bg", {
			spec: { ...spec(host, "bluegreen"), env: env("green2") },
		});
		const progress = hooks();
		const sampled = await sampleDuring(host, () => rt.apply(v2, progress.hooks));
		expect(sampled.failures).toEqual([]);
		expect(progress.log.join("\n")).toMatch(/traffic switched to bg-green/);
		expect(await deploymentNames("bg")).toEqual(["bg-green"]);
		const svc = await api.get("Service", "bg", ns);
		expect(svc?.spec?.selector?.["wcws.io/deployment"]).toBe("bg-green");
		expect(await whoamiName(host)).toBe("green2");

		// Next deploy flips back to blue.
		const v3 = desiredWorkload(scope, "bg", {
			spec: { ...spec(host, "bluegreen"), env: env("blue3") },
		});
		await rt.apply(v3, hooks().hooks);
		expect(await deploymentNames("bg")).toEqual(["bg-blue"]);
		expect(await whoamiName(host)).toBe("blue3");
	});

	it("blue/green: a failing new set never receives traffic and the old keeps serving", async () => {
		const host = hostFor(scope, "bgfail");
		const good = desiredWorkload(scope, "bgfail", {
			spec: {
				...spec(host, "bluegreen"),
				env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: "keep" },
			},
		});
		await rt.apply(good, hooks().hooks);
		await eventually(async () => (await whoamiName(host)) === "keep", { what: "reachable" });
		const bad = desiredWorkload(scope, "bgfail", {
			image: BAD_IMAGE,
			spec: spec(host, "bluegreen"),
		});
		const sampled = await sampleDuring(host, () =>
			rt.apply(bad, hooks().hooks).then(
				() => undefined,
				(e: Error) => e,
			),
		);
		expect(sampled.result?.message).toMatch(/ImagePullBackOff|ErrImagePull/);
		expect(sampled.result?.message).toMatch(/never touched and keeps serving/);
		expect(sampled.failures).toEqual([]);
		expect(await deploymentNames("bgfail")).toEqual(["bgfail-blue"]);
		expect(await whoamiName(host)).toBe("keep");
	});

	it("canary: splits traffic by weight, promotes after the health gate and restores plain ingress", async () => {
		const host = hostFor(scope, "canary");
		const env = (n: string) => ({ WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: n });
		const stable = desiredWorkload(scope, "canary", {
			spec: { ...spec(host, "canary"), env: env("stable") },
		});
		await rt.apply(stable, hooks().hooks);
		await eventually(async () => (await whoamiName(host)) === "stable", {
			what: "stable reachable",
		});

		const next = desiredWorkload(scope, "canary", {
			spec: { ...spec(host, "canary"), env: env("candidate") },
		});
		const progress = hooks();
		const sampled = await sampleDuring(host, () => rt.apply(next, progress.hooks));
		expect(sampled.result.phase).toBe("running");
		expect(sampled.failures).toEqual([]);
		// 50% weight: both versions must have been served while the canary was live.
		expect(sampled.names.get("stable")).toBeGreaterThan(0);
		expect(sampled.names.get("candidate")).toBeGreaterThan(0);
		const log = progress.log.join("\n");
		expect(log).toMatch(/receives 50% of traffic/);
		expect(log).toMatch(/promoted to stable/);

		// After promotion everything is the new revision on plain Ingress again.
		expect(await deploymentNames("canary")).toEqual(["canary"]);
		expect(
			await api.list("Service", { namespace: ns, labelSelector: `${LABELS.name}=canary` }),
		).toHaveLength(1);
		expect(
			await api.list("IngressRoute", { namespace: ns, labelSelector: `${LABELS.name}=canary` }),
		).toHaveLength(0);
		expect(
			await api.list("TraefikService", { namespace: ns, labelSelector: `${LABELS.name}=canary` }),
		).toHaveLength(0);
		expect(
			await api.list("Ingress", { namespace: ns, labelSelector: `${LABELS.name}=canary` }),
		).toHaveLength(1);
		// Weighted routing may still be draining: require ten answers in a row from the new revision.
		await eventually(
			async () => {
				for (let i = 0; i < 10; i++) if ((await whoamiName(host)) !== "candidate") return false;
				return true;
			},
			{ what: "promoted revision serving all traffic" },
		);
		expect((await rt.status([next]))[0]?.revisionId).toBe(next.revisionId);
	});

	it("canary: a crashing canary fails the gate, traffic returns to stable and the error says why", async () => {
		const host = hostFor(scope, "canaryfail");
		const stable = desiredWorkload(scope, "canaryfail", {
			spec: { ...spec(host, "canary"), env: { WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: "solid" } },
		});
		await rt.apply(stable, hooks().hooks);
		await eventually(async () => (await whoamiName(host)) === "solid", {
			what: "stable reachable",
		});

		// whoami exits immediately on an unknown flag, so the canary crash loops.
		const broken = desiredWorkload(scope, "canaryfail", {
			spec: { ...spec(host, "canary"), args: ["--no-such-flag"], health: undefined },
		});
		const sampled = await sampleDuring(host, () =>
			rt.apply(broken, hooks().hooks).then(
				() => undefined,
				(e: Error) => e,
			),
		);
		expect(sampled.result?.message).toMatch(/crash looping|exited with code/);
		expect(sampled.result?.message).toMatch(
			/stable revision was not touched|Traffic is back on the stable revision/,
		);
		expect(sampled.failures).toEqual([]);
		expect(await deploymentNames("canaryfail")).toEqual(["canaryfail"]);
		expect(
			await api.list("IngressRoute", { namespace: ns, labelSelector: `${LABELS.name}=canaryfail` }),
		).toHaveLength(0);
		expect(await whoamiName(host)).toBe("solid");
		const dep = await api.get("Deployment", "canaryfail", ns);
		expect(dep?.metadata?.annotations?.["wcws.io/revision-id"]).toBe(stable.revisionId);
	});

	it("recreate: replaces the single instance", async () => {
		const host = hostFor(scope, "recreate");
		const env = (n: string) => ({ WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: n });
		await rt.apply(
			desiredWorkload(scope, "recreate", { spec: { ...spec(host, "recreate"), env: env("r1") } }),
			hooks().hooks,
		);
		await eventually(async () => (await whoamiName(host)) === "r1", { what: "r1" });
		await rt.apply(
			desiredWorkload(scope, "recreate", { spec: { ...spec(host, "recreate"), env: env("r2") } }),
			hooks().hooks,
		);
		const dep = await api.get("Deployment", "recreate", ns);
		expect(dep?.spec?.strategy?.type).toBe("Recreate");
		await eventually(async () => (await whoamiName(host)) === "r2", { what: "r2" });
	});

	it("converts between layouts: blue/green to rolling and back leaves a single consistent Deployment", async () => {
		const host = hostFor(scope, "convert");
		const env = (n: string) => ({ WHOAMI_PORT_NUMBER: "8080", WHOAMI_NAME: n });
		await rt.apply(
			desiredWorkload(scope, "convert", { spec: { ...spec(host, "bluegreen"), env: env("c1") } }),
			hooks().hooks,
		);
		expect(await deploymentNames("convert")).toEqual(["convert-blue"]);
		await rt.apply(
			desiredWorkload(scope, "convert", { spec: { ...spec(host, "rolling"), env: env("c2") } }),
			hooks().hooks,
		);
		expect(await deploymentNames("convert")).toEqual(["convert"]);
		expect((await api.get("Service", "convert", ns))?.spec?.selector?.["wcws.io/deployment"]).toBe(
			"convert",
		);
		await eventually(async () => (await whoamiName(host)) === "c2", { what: "c2" });
	});
});
