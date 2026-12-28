import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf } from "../../../test/harness";
import {
	closeWorld,
	createService,
	createWorld,
	runningStatus,
	until,
	type World,
	waitForDeployment,
} from "../deploy/testing";

describe("deployment router", () => {
	let w: World;
	let svcId: string;
	const ids: string[] = [];

	beforeAll(async () => {
		w = await createWorld();
		const svc = await createService(w, "api");
		svcId = svc.id;
		for (const replicas of [1, 2, 3]) {
			if (replicas > 1) {
				await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas } });
			}
			const d = await w.owner.caller.service.deploy({ id: svc.id });
			await waitForDeployment(w, d.deploymentId);
			ids.push(d.deploymentId);
		}
	});
	afterAll(async () => {
		await closeWorld(w);
	});

	it("lists newest first with filters and a cursor", async () => {
		const all = await w.owner.caller.deployment.list({ serviceId: svcId });
		expect(all.items.map((d) => d.id)).toEqual([...ids].reverse());
		expect(all.items[0]).toMatchObject({
			serviceName: "api",
			status: "succeeded",
			revision: 3,
			trigger: "manual",
			projectName: "Storefront",
			environmentName: "Production",
		});
		expect(all.items[0]?.durationMs).toBeGreaterThanOrEqual(0);
		expect(all.items[0]?.triggeredByName).toBe("owner");

		const first = await w.owner.caller.deployment.list({ serviceId: svcId, limit: 2 });
		expect(first.items).toHaveLength(2);
		expect(first.nextCursor).not.toBeNull();
		const rest = await w.owner.caller.deployment.list({
			serviceId: svcId,
			limit: 2,
			...(first.nextCursor ? { cursor: first.nextCursor } : {}),
		});
		expect(rest.items.map((d) => d.id)).toEqual([ids[0]]);
		expect(rest.nextCursor).toBeNull();

		expect(
			(await w.owner.caller.deployment.list({ serviceId: svcId, status: ["failed"] })).items,
		).toEqual([]);
		expect(
			(await w.owner.caller.deployment.list({ projectId: w.projectId, status: ["succeeded"] }))
				.items,
		).toHaveLength(3);
		expect(
			(await w.owner.caller.deployment.list({ environmentId: w.envId })).items.length,
		).toBeGreaterThanOrEqual(3);
	});

	it("gets one deployment and 404s for a missing one", async () => {
		const d = await w.owner.caller.deployment.get({ id: ids[1] ?? "" });
		expect(d).toMatchObject({ id: ids[1], revision: 2, status: "succeeded" });
		expect(await codeOf(() => w.owner.caller.deployment.get({ id: "dep_missing" }))).toBe(
			"NOT_FOUND",
		);
	});

	it("pages stored log lines in order and tails them to the end", async () => {
		const id = ids[2] ?? "";
		const pages: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await w.owner.caller.deployment.logs({
				deploymentId: id,
				limit: 3,
				...(cursor ? { cursor } : {}),
			});
			pages.push(...page.items.map((l) => l.line));
			expect(page.status).toBe("succeeded");
			cursor = page.nextCursor ?? undefined;
		} while (cursor);
		expect(pages[0]).toContain("Queued revision 3");
		expect(pages.at(-1)).toContain("Deployment succeeded");
		expect(pages.length).toBeGreaterThan(5);

		const received: string[] = [];
		let done = false;
		const stream = await w.owner.caller.deployment.tail({ deploymentId: id });
		for await (const batch of stream) {
			received.push(...batch.lines.map((l) => l.line));
			if (batch.done) done = true;
		}
		expect(done).toBe(true);
		expect(received).toEqual(pages);

		const resumed = await w.owner.caller.deployment.tail({ deploymentId: id, afterId: 0 });
		const first = await resumed[Symbol.asyncIterator]().next();
		expect(first.value?.lines[0]?.line).toContain("Queued revision 3");
	});

	it("tails a running deployment live and ends when it finishes", async () => {
		const release: Array<() => void> = [];
		w.hub.handle("workload.apply", async (_n, op) => {
			await new Promise<void>((r) => release.push(r));
			return op.kind === "workload.apply" ? runningStatus(op) : {};
		});
		const svc = await createService(w, "live");
		const d = await w.owner.caller.service.deploy({ id: svc.id });
		const lines: string[] = [];
		const consumed = (async () => {
			for await (const batch of await w.owner.caller.deployment.tail({
				deploymentId: d.deploymentId,
			})) {
				lines.push(...batch.lines.map((l) => l.line));
				if (batch.done) return;
			}
		})();
		await until(() => release.length === 1 && lines.some((l) => l.startsWith("Applying")));
		expect(lines.some((l) => l.includes("Deployment succeeded"))).toBe(false);
		release[0]?.();
		await consumed;
		expect(lines.at(-1)).toContain("Deployment succeeded");
		w.hub.handle("workload.apply", (_n, op) =>
			op.kind === "workload.apply" ? runningStatus(op) : {},
		);
	});

	it("streams status transitions for one service and for the whole organization", async () => {
		const svc = await createService(w, "evented");
		const other = await createService(w, "bystander");
		const scopedSeen: string[] = [];
		const orgSeen: Array<{ serviceId: string; status: string }> = [];
		// Each loop leaves as soon as it has seen what it waits for; leaving closes the subscription.
		const scoped = (async () => {
			for await (const e of await w.owner.caller.deployment.events({ serviceId: svc.id })) {
				scopedSeen.push(e.status);
				if (e.status === "succeeded") return;
			}
		})();
		const everything = (async () => {
			for await (const e of await w.owner.caller.deployment.events({})) {
				orgSeen.push(e);
				if (e.serviceId === other.id && e.status === "succeeded") return;
			}
		})();
		// Subscriptions attach on their first read; give them a moment before the first transition.
		await new Promise((r) => setTimeout(r, 300));
		const d1 = await w.owner.caller.service.deploy({ id: svc.id });
		const d2 = await w.owner.caller.service.deploy({ id: other.id });
		await Promise.all([scoped, everything]);
		await waitForDeployment(w, d1.deploymentId);
		await waitForDeployment(w, d2.deploymentId);
		expect(scopedSeen).toEqual(["queued", "deploying", "healthcheck", "succeeded"]);
		expect(new Set(orgSeen.map((e) => e.serviceId))).toEqual(new Set([svc.id, other.id]));
	});

	it("lists rollback targets newest first and flags the active one", async () => {
		const targets = await w.owner.caller.deployment.rollbackTargets({ serviceId: svcId, limit: 2 });
		expect(targets.items.map((t) => [t.revision, t.active])).toEqual([
			[3, true],
			[2, false],
		]);
		expect(targets.nextCursor).not.toBeNull();
		const more = await w.owner.caller.deployment.rollbackTargets({
			serviceId: svcId,
			limit: 2,
			...(targets.nextCursor ? { cursor: targets.nextCursor } : {}),
		});
		expect(more.items.map((t) => t.revision)).toEqual([1]);
	});
});

/** Subscriptions run their body on the first `next()`, which is where access errors surface. */
async function firstOf<T>(stream: Promise<AsyncIterable<T>>): Promise<unknown> {
	return (await stream)[Symbol.asyncIterator]().next();
}

describe("deploy permissions and organization isolation", () => {
	let w: World;
	let viewer: Actor;
	let developer: Actor;
	let stranger: Actor;
	let svcId: string;
	let deploymentId: string;
	let revisionId: string;

	beforeAll(async () => {
		w = await createWorld();
		viewer = await w.h.addUser(w.orgId, "viewer");
		developer = await w.h.addUser(w.orgId, "developer");
		const otherOrg = await w.h.createOrg("Elsewhere");
		stranger = await w.h.addUser(otherOrg, "owner");
		const svc = await createService(w, "guarded");
		svcId = svc.id;
		const d = await w.owner.caller.service.deploy({ id: svc.id });
		deploymentId = d.deploymentId;
		revisionId = d.revisionId;
		await waitForDeployment(w, deploymentId);
	});
	afterAll(async () => {
		await closeWorld(w);
	});

	it("lets viewers read deployment data but not change anything", async () => {
		expect((await viewer.caller.deployment.list({ serviceId: svcId })).items).toHaveLength(1);
		expect((await viewer.caller.service.status({ id: svcId })).serviceId).toBe(svcId);
		const denied = [
			() => viewer.caller.service.deploy({ id: svcId }),
			() => viewer.caller.service.rollback({ id: svcId, revisionId }),
			() => viewer.caller.service.restart({ id: svcId }),
			() => viewer.caller.service.stop({ id: svcId }),
			() => viewer.caller.service.start({ id: svcId }),
			() => viewer.caller.service.remove({ id: svcId }),
			() => viewer.caller.deployment.cancel({ id: deploymentId }),
			() => viewer.caller.deployment.rollbackTargets({ serviceId: svcId }),
			() => viewer.caller.deploy.createPreview({ serviceId: svcId, pullRequest: 1, ref: "main" }),
		];
		for (const call of denied) expect(await codeOf(call)).toBe("FORBIDDEN");
	});

	it("lets developers deploy and roll back", async () => {
		const svc = await w.owner.caller.service.get({ id: svcId });
		await w.owner.caller.service.update({ id: svcId, spec: { ...svc.spec, replicas: 2 } });
		const d = await developer.caller.service.deploy({ id: svcId });
		expect((await waitForDeployment(w, d.deploymentId)).status).toBe("succeeded");
		const back = await developer.caller.service.rollback({ id: svcId, revisionId });
		expect((await waitForDeployment(w, back.deploymentId)).trigger).toBe("rollback");
	});

	it("shows another organization nothing: every procedure answers NOT_FOUND for foreign ids", async () => {
		const calls: Array<[string, () => Promise<unknown>]> = [
			["service.deploy", () => stranger.caller.service.deploy({ id: svcId })],
			["service.rollback", () => stranger.caller.service.rollback({ id: svcId, revisionId })],
			["service.restart", () => stranger.caller.service.restart({ id: svcId })],
			["service.stop", () => stranger.caller.service.stop({ id: svcId })],
			["service.start", () => stranger.caller.service.start({ id: svcId })],
			["service.status", () => stranger.caller.service.status({ id: svcId })],
			["service.remove", () => stranger.caller.service.remove({ id: svcId, force: true })],
			["deployment.get", () => stranger.caller.deployment.get({ id: deploymentId })],
			["deployment.logs", () => stranger.caller.deployment.logs({ deploymentId })],
			["deployment.tail", () => firstOf(stranger.caller.deployment.tail({ deploymentId }))],
			["deployment.cancel", () => stranger.caller.deployment.cancel({ id: deploymentId })],
			["deployment.events", () => firstOf(stranger.caller.deployment.events({ serviceId: svcId }))],
			[
				"deployment.rollbackTargets",
				() => stranger.caller.deployment.rollbackTargets({ serviceId: svcId }),
			],
			["deploy.previews", () => stranger.caller.deploy.previews({ serviceId: svcId })],
			[
				"deploy.createPreview",
				() =>
					stranger.caller.deploy.createPreview({ serviceId: svcId, pullRequest: 1, ref: "main" }),
			],
			[
				"deploy.removePreview",
				() => stranger.caller.deploy.removePreview({ serviceId: svcId, pullRequest: 1 }),
			],
		];
		for (const [name, call] of calls) expect(await codeOf(call), name).toBe("NOT_FOUND");
		expect((await stranger.caller.deployment.list({ serviceId: svcId })).items).toEqual([]);
		expect((await stranger.caller.deployment.list({})).items).toEqual([]);
		// Nothing of the above reached the node or removed the service.
		expect(w.hub.callsOf("workload.remove")).toHaveLength(0);
		expect((await w.owner.caller.service.get({ id: svcId })).id).toBe(svcId);
	});

	it("rejects a revision from another service of the same organization", async () => {
		const other = await createService(w, "unrelated");
		expect(await codeOf(() => w.owner.caller.service.rollback({ id: other.id, revisionId }))).toBe(
			"NOT_FOUND",
		);
	});
});
