import { auditLog, deployment, deploymentLog, node, service, serviceRevision } from "@wcws/db";
import type { Op } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codeOf } from "../../../test/harness";
import type { DnsLookup } from "../../dns-lookup";
import { DEPLOY_HOOK_ROUTES } from "./hook-http";
import {
	builtImage,
	closeWorld,
	createService,
	createWorld,
	gitSource,
	logLines,
	runningStatus,
	type World,
	waitForDeployment,
} from "./testing";

type ApplyOp = Extract<Op, { kind: "workload.apply" }>;
type BuildOp = Extract<Op, { kind: "build.run" }>;

const DIGEST = `sha256:${"b".repeat(64)}`;

describe("service runtime options, build secrets, domain check and deploy hook", () => {
	let w: World;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;
	const applies = (): ApplyOp[] =>
		w.hub.callsOf("workload.apply").flatMap((c) => (c.op.kind === "workload.apply" ? [c.op] : []));
	const builds = (): BuildOp[] =>
		w.hub.callsOf("build.run").flatMap((c) => (c.op.kind === "build.run" ? [c.op] : []));
	const message = async (fn: () => Promise<unknown>): Promise<string> => {
		try {
			await fn();
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
		return "no error";
	};

	beforeAll(async () => {
		w = await createWorld();
	});
	afterAll(async () => {
		await closeWorld(w);
	});
	beforeEach(async () => {
		w.hub.calls.length = 0;
		w.hub.setOnline(w.nodeId);
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
		w.hub.handle("build.run", (_n, op) => (op.kind === "build.run" ? builtImage(op, DIGEST) : {}));
		await w.owner.caller.settings.update({
			allowedRegistries: [],
			scanImages: false,
			allowExtraNetworks: false,
		});
	});

	describe("rebuild (noCache)", () => {
		it("reaches the build op and the deployment row, and a plain deploy does not set it", async () => {
			const svc = await createService(w, name("rebuild"), { source: gitSource() });
			const plain = await w.owner.caller.service.deploy({ id: svc.id });
			await waitForDeployment(w, plain.deploymentId);
			expect(builds().at(-1)?.noCache).toBeUndefined();

			const rebuilt = await w.owner.caller.service.deploy({ id: svc.id, noCache: true });
			const done = await waitForDeployment(w, rebuilt.deploymentId);
			expect(done.status).toBe("succeeded");
			expect(done.noCache).toBe(true);
			expect(builds().at(-1)?.noCache).toBe(true);
			expect((await logLines(w, rebuilt.deploymentId)).join("\n")).toMatch(
				/without the layer cache/,
			);
		});

		it("is refused for an image service", async () => {
			const svc = await createService(w, name("image"));
			expect(await codeOf(() => w.owner.caller.service.deploy({ id: svc.id, noCache: true }))).toBe(
				"BAD_REQUEST",
			);
		});

		it("needs the deploy permission like any deploy", async () => {
			const viewer = await w.h.addUser(w.orgId, "viewer");
			const svc = await createService(w, name("perm"), { source: gitSource() });
			expect(await codeOf(() => viewer.caller.service.deploy({ id: svc.id, noCache: true }))).toBe(
				"FORBIDDEN",
			);
		});
	});

	describe("actions", () => {
		it("lets a viewer read but not reload, stop or start", async () => {
			const viewer = await w.h.addUser(w.orgId, "viewer");
			const svc = await createService(w, name("actions"));
			const dep = await w.owner.caller.service.deploy({ id: svc.id });
			await waitForDeployment(w, dep.deploymentId);
			expect(await codeOf(() => viewer.caller.service.restart({ id: svc.id }))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.service.stop({ id: svc.id }))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.service.start({ id: svc.id }))).toBe("FORBIDDEN");
			expect((await viewer.caller.service.status({ id: svc.id })).desiredState).toBe("running");
		});
	});

	describe("runtime option policy", () => {
		it("refuses extra networks until the organization allows them", async () => {
			const refused = await message(() =>
				createService(w, name("net"), { extraNetworks: ["shared-db"] }),
			);
			expect(refused).toMatch(/extraNetworks/);
			await w.owner.caller.settings.update({ allowExtraNetworks: true });
			const svc = await createService(w, name("net"), { extraNetworks: ["shared-db"] });
			const dep = await w.owner.caller.service.deploy({ id: svc.id });
			await waitForDeployment(w, dep.deploymentId);
			expect(applies().at(-1)?.workload).toMatchObject({
				allowExtraNetworks: true,
				spec: { extraNetworks: ["shared-db"] },
			});
		});

		it("refuses platform and engine networks even when the flag is on", async () => {
			await w.owner.caller.settings.update({ allowExtraNetworks: true });
			for (const bad of ["wcws-edge", "Wcws-other-scope", "host", "bridge"]) {
				expect(
					await message(() => createService(w, name("bad"), { extraNetworks: [bad] })),
				).toMatch(/platform or engine network/);
			}
		});

		it("refuses root through the user field under the restricted profile", async () => {
			for (const user of ["0", "0:1000", "1000:0"]) {
				expect(await message(() => createService(w, name("root"), { user }))).toMatch(/root/);
			}
			const ok = await createService(w, name("uid"), { user: "1000:1000" });
			expect(ok.spec.user).toBe("1000:1000");
		});

		it("never stores a nonexistent restart policy and keeps unless-stopped by default", async () => {
			const svc = await createService(w, name("restart"));
			expect(svc.spec.restartPolicy).toBe("unless-stopped");
			expect(
				await message(() => createService(w, name("restart"), { restartPolicy: "sometimes" })),
			).not.toBe("no error");
		});

		it("fails a deployment to a Kubernetes node that cannot honour a Docker-only field", async () => {
			const svc = await createService(w, name("k8s"), {
				ulimits: [{ name: "nofile", soft: 1024, hard: 2048 }],
			});
			await w.h.db.db.update(node).set({ runtime: "kubernetes" }).where(eq(node.id, w.nodeId));
			try {
				const dep = await w.owner.caller.service.deploy({ id: svc.id });
				const done = await waitForDeployment(w, dep.deploymentId);
				expect(done.status).toBe("failed");
				expect(done.error).toMatch(/do not support process limits/);
				expect(applies()).toHaveLength(0);
			} finally {
				await w.h.db.db.update(node).set({ runtime: "docker" }).where(eq(node.id, w.nodeId));
			}
		});
	});

	describe("build secrets", () => {
		const buildWith = (secretName: string) =>
			gitSource({
				build: {
					type: "dockerfile",
					dockerfilePath: "Dockerfile",
					args: { PLAIN: "visible" },
					argSecrets: [{ name: "NPM_TOKEN", secretName }],
				},
			});

		it("resolves a secret into the build op, scrubs it from logs at any length, and stores no value", async () => {
			const value = "q9z";
			await w.owner.caller.secret.create({ environmentId: w.envId, name: "NPM", value });
			const svc = await createService(w, name("bsec"), { source: buildWith("NPM") });
			w.hub.handle("build.run", (_n, op, ctx) => {
				if (op.kind !== "build.run") return {};
				ctx.emit({
					type: "event",
					event: "build.log",
					buildId: op.buildId,
					ts: 1,
					line: `npm login with q9z done`,
				});
				return builtImage(op, DIGEST);
			});
			const dep = await w.owner.caller.service.deploy({ id: svc.id });
			const done = await waitForDeployment(w, dep.deploymentId);
			expect(done.status).toBe("succeeded");

			const op = builds().at(-1);
			expect(op?.secretArgs).toEqual({ NPM_TOKEN: value });
			expect(op?.build).toMatchObject({ type: "dockerfile", args: { PLAIN: "visible" } });

			const lines = await logLines(w, dep.deploymentId);
			expect(lines.some((l) => l.includes("npm login with"))).toBe(true);
			expect(lines.join("\n")).not.toContain(value);
			const stored = JSON.stringify([
				await w.h.db.db.select().from(deployment).where(eq(deployment.id, dep.deploymentId)),
				await w.h.db.db.select().from(deploymentLog),
				await w.h.db.db.select().from(serviceRevision).where(eq(serviceRevision.serviceId, svc.id)),
				await w.h.db.db.select().from(service).where(eq(service.id, svc.id)),
				await w.h.db.db.select().from(auditLog),
			]);
			expect(stored).not.toContain(`"${value}"`);
			expect(stored).not.toContain("npm login with q9z");
			expect(stored).toContain("NPM_TOKEN");
		});

		it("is refused when the secret does not exist, and when a name is both plain and secret", async () => {
			expect(
				await message(() => createService(w, name("nosecret"), { source: buildWith("MISSING") })),
			).toMatch(/MISSING/);
			expect(
				await message(() =>
					createService(w, name("dup"), {
						source: gitSource({
							build: {
								type: "dockerfile",
								dockerfilePath: "Dockerfile",
								args: { NPM_TOKEN: "x" },
								argSecrets: [{ name: "NPM_TOKEN", secretName: "NPM" }],
							},
						}),
					}),
				),
			).toMatch(/already set as a build argument/);
		});
	});

	describe("domain check", () => {
		const stub = (a: string[]): DnsLookup => ({
			resolve4: async () => a,
			resolve6: async () => {
				throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
			},
		});

		it("compares the name with the node's connection address", async () => {
			const svc = await createService(w, name("dns"));
			w.h.deps.dns = stub(["93.184.216.34"]);
			await w.h.db.db
				.update(node)
				.set({ info: { connectedFrom: "::ffff:93.184.216.34" } })
				.where(eq(node.id, w.nodeId));
			const ok = await w.owner.caller.service.checkDomain({ id: svc.id, host: "shop.example.com" });
			expect(ok).toMatchObject({ status: "ok", expected: "93.184.216.34" });

			w.h.deps.dns = stub(["8.8.4.4"]);
			const wrong = await w.owner.caller.service.checkDomain({
				id: svc.id,
				host: "shop.example.com",
			});
			expect(wrong.status).toBe("wrong-address");
		});

		it("reports an unknown server address honestly and refuses internal names", async () => {
			const svc = await createService(w, name("dns"));
			w.h.deps.dns = stub(["93.184.216.34"]);
			await w.h.db.db
				.update(node)
				.set({ info: { connectedFrom: "127.0.0.1" } })
				.where(eq(node.id, w.nodeId));
			const res = await w.owner.caller.service.checkDomain({
				id: svc.id,
				host: "shop.example.com",
			});
			expect(res).toMatchObject({ status: "unknown-address", expected: null });
			expect(
				await codeOf(() => w.owner.caller.service.checkDomain({ id: svc.id, host: "db.internal" })),
			).toBe("BAD_REQUEST");
		});

		it("lets a viewer check, and is scoped to the caller's organization", async () => {
			const svc = await createService(w, name("dns"));
			w.h.deps.dns = stub(["93.184.216.34"]);
			const viewer = await w.h.addUser(w.orgId, "viewer");
			expect(
				(await viewer.caller.service.checkDomain({ id: svc.id, host: "a.example.com" })).status,
			).toBeDefined();
			const otherOrg = await w.h.createOrg("Elsewhere");
			const stranger = await w.h.addUser(otherOrg, "owner");
			expect(
				await codeOf(() =>
					stranger.caller.service.checkDomain({ id: svc.id, host: "a.example.com" }),
				),
			).toBe("NOT_FOUND");
		});
	});

	describe("deploy hook", () => {
		const pathOf = (url: string) => new URL(url).pathname;
		const post = (path: string, init: RequestInit = {}) =>
			w.h.app.request(path, { method: "POST", ...init });

		it("creates a hook once, then reports only that it exists", async () => {
			const svc = await createService(w, name("hook"));
			expect(await w.owner.caller.service.deployHookInfo({ id: svc.id })).toEqual({
				exists: false,
				createdAt: null,
			});
			const made = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			expect(made.url).toMatch(new RegExp(`/hooks/deploy/${svc.id}/[A-Za-z0-9_-]{43}$`));
			const info = await w.owner.caller.service.deployHookInfo({ id: svc.id });
			expect(info.exists).toBe(true);
			expect(JSON.stringify(info)).not.toContain(made.url.split("/").pop() as string);
		});

		it("queues a deploy of the current spec with the webhook trigger and answers 202", async () => {
			const svc = await createService(w, name("hook"));
			const { url } = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			const res = await post(pathOf(url), { body: "ignored body" });
			expect(res.status).toBe(202);
			const { deploymentId } = (await res.json()) as { deploymentId: string };
			const done = await waitForDeployment(w, deploymentId);
			expect(done.status).toBe("succeeded");
			expect(done.trigger).toBe("webhook");
			expect(done.noCache).toBe(false);
		});

		it("rebuilds without the cache with ?noCache=1", async () => {
			const svc = await createService(w, name("hook"), { source: gitSource() });
			const { url } = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			const res = await post(`${pathOf(url)}?noCache=1`);
			expect(res.status).toBe(202);
			const { deploymentId } = (await res.json()) as { deploymentId: string };
			expect((await waitForDeployment(w, deploymentId)).noCache).toBe(true);
			expect(builds().at(-1)?.noCache).toBe(true);
		});

		it("answers the same 404 for a wrong token, a wrong service and an unknown service", async () => {
			const a = await createService(w, name("hook"));
			const b = await createService(w, name("hook"));
			const hookA = await w.owner.caller.service.regenerateDeployHook({ id: a.id });
			await w.owner.caller.service.regenerateDeployHook({ id: b.id });
			const tokenA = hookA.url.split("/").pop() as string;
			const wrongToken = await post(`/hooks/deploy/${a.id}/${"x".repeat(43)}`);
			const wrongService = await post(`/hooks/deploy/${b.id}/${tokenA}`);
			const unknown = await post(`/hooks/deploy/svc_nope/${tokenA}`);
			const malformed = await post(`/hooks/deploy/${a.id}/short`);
			const bodies = await Promise.all(
				[wrongToken, wrongService, unknown, malformed].map(async (r) => [r.status, await r.text()]),
			);
			for (const entry of bodies) expect(entry).toEqual(bodies[0]);
			expect(bodies[0]?.[0]).toBe(404);
		});

		it("accepts POST only", async () => {
			const svc = await createService(w, name("hook"));
			const { url } = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			const get = await w.h.app.request(pathOf(url));
			expect(get.status).toBe(404);
		});

		it("stops the old token working when regenerated, and when removed", async () => {
			const svc = await createService(w, name("hook"));
			const first = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			const second = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			expect(first.url).not.toBe(second.url);
			expect((await post(pathOf(first.url))).status).toBe(404);
			expect((await post(pathOf(second.url))).status).toBe(202);
			expect(await w.owner.caller.service.removeDeployHook({ id: svc.id })).toEqual({
				removed: true,
			});
			expect((await post(pathOf(second.url))).status).toBe(404);
			expect(await w.owner.caller.service.removeDeployHook({ id: svc.id })).toEqual({
				removed: false,
			});
		});

		it("needs service:update to manage the hook", async () => {
			const viewer = await w.h.addUser(w.orgId, "viewer");
			const svc = await createService(w, name("hook"));
			for (const call of [
				() => viewer.caller.service.deployHookInfo({ id: svc.id }),
				() => viewer.caller.service.regenerateDeployHook({ id: svc.id }),
				() => viewer.caller.service.removeDeployHook({ id: svc.id }),
			]) {
				expect(await codeOf(call)).toBe("FORBIDDEN");
			}
		});

		it("keeps the token out of the audit log, the deployment log and every row", async () => {
			const svc = await createService(w, name("hook"));
			const { url } = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			const token = url.split("/").pop() as string;
			const res = await post(pathOf(url));
			const { deploymentId } = (await res.json()) as { deploymentId: string };
			await waitForDeployment(w, deploymentId);
			const everything = JSON.stringify([
				await w.h.db.db.select().from(auditLog),
				await w.h.db.db.select().from(deploymentLog),
				await w.h.db.db.select().from(deployment),
				await w.h.db.db.select().from(service),
			]);
			expect(everything).not.toContain(token);
			const hookAudit = await w.h.db.db
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "webhook.deploy"));
			expect(hookAudit.some((a) => a.resourceId === svc.id)).toBe(true);
		});

		it("is registered and mounted", () => {
			const mounted = w.h.app.routes.map((r) => `${r.method} ${r.path}`);
			for (const route of DEPLOY_HOOK_ROUTES) {
				expect(mounted).toContain(`${route.method} ${route.path}`);
			}
		});

		it("limits a valid service to 30 calls a minute, then a caller guessing tokens by address", async () => {
			const svc = await createService(w, name("hook"));
			const { url } = await w.owner.caller.service.regenerateDeployHook({ id: svc.id });
			const statuses: number[] = [];
			for (let i = 0; i < 32; i++) statuses.push((await post(pathOf(url))).status);
			expect(statuses.slice(0, 30).every((s) => s === 202)).toBe(true);
			expect(statuses[30]).toBe(429);

			const guesses: number[] = [];
			for (let i = 0; i < 40; i++) {
				guesses.push((await post(`/hooks/deploy/${svc.id}/${"y".repeat(43)}`)).status);
			}
			expect(guesses).toContain(429);
		});
	});
});
