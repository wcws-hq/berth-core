import { auditLog, deployment, node, service, serviceRevision } from "@wcws/db";
import { AppError, type Op } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf } from "../../../test/harness";
import {
	closeWorld,
	createService,
	createWorld,
	logLines,
	runningStatus,
	type World,
	waitForDeployment,
} from "../deploy/testing";
import { moveWarnings } from "./move";

type ApplyOp = Extract<Op, { kind: "workload.apply" }>;

describe("service.moveToNode", () => {
	let w: World;
	let second: string;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;

	const healthy = (_node: string, op: Op) =>
		op.kind === "workload.apply" ? runningStatus(op) : {};

	beforeAll(async () => {
		w = await createWorld();
	});
	afterAll(async () => {
		await closeWorld(w);
	});
	beforeEach(async () => {
		w.hub.calls.length = 0;
		w.hub.handle("workload.apply", healthy);
		second = await w.h.addNode(w.orgId, "second");
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, second));
		w.hub.setOnline(second);
	});

	/** A service that has been deployed once on the first node. */
	async function deployed(over: Record<string, unknown> = {}) {
		const svc = await createService(w, name("mv"), over);
		const first = await w.owner.caller.service.deploy({ id: svc.id });
		await waitForDeployment(w, first.deploymentId);
		w.hub.calls.length = 0;
		return svc;
	}

	const row = async (id: string) =>
		(await w.h.db.db.select().from(service).where(eq(service.id, id)))[0];
	const revisions = async (id: string) =>
		w.h.db.db.select().from(serviceRevision).where(eq(serviceRevision.serviceId, id));
	const moveAudits = async (id: string) =>
		w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.move"), eq(auditLog.resourceId, id)));

	it("deploys on the target first, switches placement, then removes the old workload and keeps volumes", async () => {
		const svc = await deployed({ volumes: [{ name: "data", mountPath: "/data", sizeGiB: 1 }] });
		const before = await revisions(svc.id);
		const moved = await w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second });
		expect(moved).toMatchObject({ fromNodeId: w.nodeId, toNodeId: second, status: "queued" });
		expect(moved.warnings.join(" ")).toMatch(/Volume data is NOT migrated/);
		// Nothing changes while the deployment has not succeeded.
		const done = await waitForDeployment(w, moved.deploymentId);
		expect(done.status).toBe("succeeded");
		expect(done.nodeId).toBe(second);

		const sequence = w.hub.calls
			.filter((c) => c.op.kind === "workload.apply" || c.op.kind === "workload.remove")
			.map((c) => `${c.op.kind}@${c.nodeId === second ? "target" : "old"}`);
		expect(sequence).toEqual(["workload.apply@target", "workload.remove@old"]);
		for (const call of w.hub.callsOf("workload.remove")) {
			expect(call.op).toMatchObject({ purgeVolumes: false });
		}

		const after = await row(svc.id);
		expect(after?.nodeId).toBe(second);
		expect(after?.spec.nodeId).toBe(second);
		expect(after?.currentRevisionId).toBe(moved.revisionId);
		expect(await revisions(svc.id)).toHaveLength(before.length + 1);
		expect(
			(
				await w.h.db.db
					.select()
					.from(serviceRevision)
					.where(eq(serviceRevision.id, moved.revisionId))
			)[0]?.note,
		).toMatch(/Move to node/);
		const status = await w.owner.caller.service.status({ id: svc.id });
		expect(status.node?.id).toBe(second);

		const audits = await moveAudits(svc.id);
		expect(audits.map((a) => a.metadata)).toEqual([
			expect.objectContaining({
				phase: "queued",
				fromNodeId: w.nodeId,
				toNodeId: second,
				deploymentId: moved.deploymentId,
			}),
			expect.objectContaining({
				phase: "finished",
				success: true,
				fromNodeId: w.nodeId,
				toNodeId: second,
				revision: moved.revision,
				deploymentId: moved.deploymentId,
			}),
		]);
		expect(JSON.stringify(audits)).not.toMatch(/password|secret/i);
	});

	it("keeps the old workload and placement when the target fails its health check", async () => {
		const svc = await deployed();
		const beforeRow = await row(svc.id);
		w.hub.handle("workload.apply", (nodeId, op) => {
			if (nodeId === second)
				throw new AppError("RUNTIME_ERROR", "Health check failed: no ready replicas.");
			return op.kind === "workload.apply" ? runningStatus(op as ApplyOp) : {};
		});
		const moved = await w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second });
		const done = await waitForDeployment(w, moved.deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toMatch(/Health check failed/);

		const after = await row(svc.id);
		expect(after?.nodeId).toBe(w.nodeId);
		expect(after?.spec.nodeId).toBe(w.nodeId);
		expect(after?.currentRevisionId).toBe(beforeRow?.currentRevisionId);
		// The failed attempt stays on record as its own immutable revision.
		expect((await revisions(svc.id)).some((r) => r.id === moved.revisionId)).toBe(true);
		// The old node is never asked to remove anything; only the unfinished copy on the target is cleaned up.
		expect(w.hub.callsOf("workload.remove").map((c) => c.nodeId)).toEqual([second]);
		expect(w.hub.callsOf("workload.remove")[0]?.op).toMatchObject({ purgeVolumes: false });
		expect((await logLines(w, moved.deploymentId)).join("\n")).toMatch(
			/previous workload keeps serving/,
		);

		const finished = (await moveAudits(svc.id)).find((a) => a.metadata.phase === "finished");
		expect(finished?.metadata).toMatchObject({
			success: false,
			outcome: "failed",
			toNodeId: second,
		});
		const status = await w.owner.caller.service.status({ id: svc.id });
		expect(status.node?.id).toBe(w.nodeId);
		expect(status.latestDeployment?.status).toBe("failed");
	});

	it("fails and leaves the old workload serving when the target goes offline before the rollout", async () => {
		const svc = await deployed();
		w.hub.handle("workload.apply", () => {
			throw new AppError("AGENT_OFFLINE", "The node is offline.");
		});
		const moved = await w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second });
		const done = await waitForDeployment(w, moved.deploymentId);
		expect(done.status).toBe("failed");
		expect((await row(svc.id))?.nodeId).toBe(w.nodeId);
		expect(w.hub.callsOf("workload.remove").some((c) => c.nodeId === w.nodeId)).toBe(false);
	});

	it("does not apply the move when the spec was edited while it ran, and removes the target copy", async () => {
		const svc = await deployed();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		w.hub.handle("workload.apply", async (nodeId, op) => {
			if (nodeId === second) {
				entered.resolve();
				await release.promise;
			}
			return op.kind === "workload.apply" ? runningStatus(op) : {};
		});
		const moved = await w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second });
		await entered.promise;
		const current = await row(svc.id);
		if (!current) throw new Error("service missing");
		await w.owner.caller.service.update({ id: svc.id, spec: { ...current.spec, replicas: 2 } });
		release.resolve();
		const done = await waitForDeployment(w, moved.deploymentId);
		expect(done.status).toBe("failed");
		expect(done.error).toMatch(/edited while it was moving/);
		expect((await row(svc.id))?.nodeId).toBe(w.nodeId);
		expect(w.hub.callsOf("workload.remove").map((c) => c.nodeId)).toEqual([second]);
	});

	it("still completes when the old node is offline, telling the user its copy stays", async () => {
		const svc = await deployed();
		const oldNode = w.nodeId;
		w.hub.handle("workload.apply", (_n, op) => {
			if (op.kind !== "workload.apply") return {};
			w.hub.setOnline(oldNode, false);
			return runningStatus(op);
		});
		try {
			const moved = await w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second });
			const done = await waitForDeployment(w, moved.deploymentId);
			expect(done.status).toBe("succeeded");
			expect(w.hub.callsOf("workload.remove")).toHaveLength(0);
			expect((await logLines(w, moved.deploymentId)).join("\n")).toMatch(/former node is offline/);
			expect((await row(svc.id))?.nodeId).toBe(second);
		} finally {
			w.hub.setOnline(oldNode);
		}
	});

	it("allows moving a database but warns that its data is not migrated", () => {
		const warnings = moveWarnings(
			{ database: { engine: "postgres" }, volumes: [], domains: [] } as never,
			{ name: "n1" },
			{ name: "n2", capabilities: ["deploy"] },
		);
		expect(warnings.join(" ")).toMatch(/Database data is NOT migrated/);
		const routed = moveWarnings(
			{ volumes: [], domains: [{ host: "a.example.com" }] } as never,
			undefined,
			{ name: "n2", capabilities: ["deploy"] },
		);
		expect(routed.join(" ")).toMatch(/DNS/);
		expect(routed.join(" ")).toMatch(/ingress/);
	});

	describe("rejections", () => {
		it("refuses same node, missing, revoked, offline, non-deploy and foreign nodes", async () => {
			const svc = await deployed();
			const move = (targetNodeId: string) => () =>
				w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId });

			expect(await codeOf(move(w.nodeId))).toBe("BAD_REQUEST");
			expect(await codeOf(move("nod_missing"))).toBe("NOT_FOUND");

			const revoked = await w.h.addNode(w.orgId, "revoked");
			await w.h.db.db.update(node).set({ status: "revoked" }).where(eq(node.id, revoked));
			w.hub.setOnline(revoked);
			expect(await codeOf(move(revoked))).toBe("BAD_REQUEST");

			const offline = await w.h.addNode(w.orgId, "offline");
			await w.h.db.db
				.update(node)
				.set({ capabilities: ["deploy"] })
				.where(eq(node.id, offline));
			expect(await codeOf(move(offline))).toBe("CONFLICT");

			const buildOnly = await w.h.addNode(w.orgId, "buildonly");
			await w.h.db.db
				.update(node)
				.set({ capabilities: ["build"] })
				.where(eq(node.id, buildOnly));
			w.hub.setOnline(buildOnly);
			expect(await codeOf(move(buildOnly))).toBe("BAD_REQUEST");

			const otherOrg = await w.h.createOrg("Other");
			const foreign = await w.h.addNode(otherOrg, "foreign");
			w.hub.setOnline(foreign);
			expect(await codeOf(move(foreign))).toBe("NOT_FOUND");

			expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
			expect((await row(svc.id))?.nodeId).toBe(w.nodeId);
			expect(await moveAudits(svc.id)).toHaveLength(0);
		});

		it("refuses a stopped service, a busy one and a preview", async () => {
			const svc = await deployed();
			await w.owner.caller.service.stop({ id: svc.id });
			expect(
				await codeOf(() => w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second })),
			).toBe("CONFLICT");

			const busy = await deployed();
			await w.h.db.db.insert(deployment).values({
				id: `dep_busy${counter}`,
				organizationId: w.orgId,
				serviceId: busy.id,
				revisionId: (await row(busy.id))?.currentRevisionId ?? "",
				status: "queued",
				trigger: "manual",
			});
			expect(
				await codeOf(() =>
					w.owner.caller.service.moveToNode({ id: busy.id, targetNodeId: second }),
				),
			).toBe("CONFLICT");
			await w.h.db.db.delete(deployment).where(eq(deployment.id, `dep_busy${counter}`));

			const parent = await deployed();
			const preview = await createService(w, name("pr"));
			await w.h.db.db
				.update(service)
				.set({ previewOfId: parent.id, previewNumber: 1 })
				.where(eq(service.id, preview.id));
			expect(
				await codeOf(() =>
					w.owner.caller.service.moveToNode({ id: preview.id, targetNodeId: second }),
				),
			).toBe("BAD_REQUEST");
		});

		it("rejects a target whose node-dependent policy fails (host port taken on that node)", async () => {
			const settings = await w.owner.caller.settings.get();
			await w.owner.caller.settings.update({ ...settings, allowPublishedPorts: true });
			try {
				const ports = [{ container: 80, protocol: "tcp" as const, publish: { hostPort: 19443 } }];
				const claimed = await createService(w, name("taken"), { ports }, second);
				expect(claimed.nodeId).toBe(second);
				const svc = await createService(w, name("clash"), { ports });
				const code = await codeOf(() =>
					w.owner.caller.service.moveToNode({ id: svc.id, targetNodeId: second }),
				);
				expect(code).toBe("UNPROCESSABLE_CONTENT");
				expect((await row(svc.id))?.nodeId).toBe(w.nodeId);
				const violation = await w.h.db.db
					.select()
					.from(auditLog)
					.where(and(eq(auditLog.action, "policy.violation"), eq(auditLog.resourceId, svc.id)));
				expect(violation[0]?.metadata).toMatchObject({ attempted: "service.move" });
			} finally {
				await w.owner.caller.settings.update({ ...settings, allowPublishedPorts: false });
			}
		});
	});

	describe("access", () => {
		let viewer: Actor;
		let developer: Actor;
		let updateOnly: Actor;
		let deployOnly: Actor;
		let stranger: Actor;
		let svcId: string;

		beforeAll(async () => {
			viewer = await w.h.addUser(w.orgId, "viewer");
			developer = await w.h.addUser(w.orgId, "developer");
			updateOnly = await w.h.addUser(
				w.orgId,
				await w.h.addCustomRole(w.orgId, ["service:read", "service:update"], "u"),
				"u",
			);
			deployOnly = await w.h.addUser(
				w.orgId,
				await w.h.addCustomRole(w.orgId, ["service:read", "service:deploy"], "d"),
				"d",
			);
			stranger = await w.h.addUser(await w.h.createOrg("Elsewhere"), "owner");
			svcId = (await createService(w, name("acl"))).id;
		});

		it("needs both service:update and service:deploy", async () => {
			const input = () => ({ id: svcId, targetNodeId: second });
			expect(await codeOf(() => viewer.caller.service.moveToNode(input()))).toBe("FORBIDDEN");
			expect(await codeOf(() => updateOnly.caller.service.moveToNode(input()))).toBe("FORBIDDEN");
			expect(await codeOf(() => deployOnly.caller.service.moveToNode(input()))).toBe("FORBIDDEN");
			expect(w.hub.callsOf("workload.apply")).toHaveLength(0);
		});

		it("lets a developer move and shows a foreign organization nothing", async () => {
			expect(
				await codeOf(() => stranger.caller.service.moveToNode({ id: svcId, targetNodeId: second })),
			).toBe("NOT_FOUND");
			const moved = await developer.caller.service.moveToNode({ id: svcId, targetNodeId: second });
			expect((await waitForDeployment(w, moved.deploymentId)).status).toBe("succeeded");
			expect((await moveAudits(svcId))[0]?.actorId).toBe(developer.userId);
		});
	});
});
