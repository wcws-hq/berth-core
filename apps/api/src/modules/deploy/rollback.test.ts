import { auditLog, node, service, serviceRevision } from "@wcws/db";
import { isLocalImage, type Op } from "@wcws/shared";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { codeOf } from "../../../test/harness";
import { specHash } from "../service/service";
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

const DIGEST = `sha256:${"b".repeat(64)}`;

describe("rollback makes the rolled-back state the saved state", () => {
	let w: World;
	let counter = 0;
	const name = (base: string) => `${base}-${++counter}`;

	const applies = (): ApplyOp[] =>
		w.hub.callsOf("workload.apply").flatMap((c) => (c.op.kind === "workload.apply" ? [c.op] : []));
	const revisions = (serviceId: string) =>
		w.h.db.db
			.select()
			.from(serviceRevision)
			.where(eq(serviceRevision.serviceId, serviceId))
			.orderBy(asc(serviceRevision.number));
	const saved = async (serviceId: string) =>
		(await w.h.db.db.select().from(service).where(eq(service.id, serviceId)))[0];
	const deploy = async (id: string) => {
		const queued = await w.owner.caller.service.deploy({ id });
		return { queued, done: await waitForDeployment(w, queued.deploymentId) };
	};

	/** Revision 1 runs with one replica, revision 2 with two: rolling back to 1 has something to undo. */
	const twoRevisions = async (label: string, over: Record<string, unknown> = {}) => {
		const svc = await createService(w, name(label), over);
		const first = await deploy(svc.id);
		await w.owner.caller.service.update({ id: svc.id, spec: { ...svc.spec, replicas: 2 } });
		const second = await deploy(svc.id);
		expect(second.done.status).toBe("succeeded");
		return { svc, first: first.done, second: second.done };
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
		await w.owner.caller.settings.update({ allowedRegistries: [], scanImages: false });
	});

	it("creates the next revision as a copy of the target, saves it and deploys it", async () => {
		const { svc, first } = await twoRevisions("copy");
		const before = await revisions(svc.id);
		expect(before.map((r) => r.number)).toEqual([1, 2]);

		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		const done = await waitForDeployment(w, back.deploymentId);
		expect(done.status).toBe("succeeded");
		expect(back.revision).toBe(3);
		expect(done.revisionId).toBe(back.revisionId);

		const after = await revisions(svc.id);
		expect(after.map((r) => r.number)).toEqual([1, 2, 3]);
		const [one, , three] = after;
		expect(three).toMatchObject({
			id: back.revisionId,
			note: "Rolled back to revision 1",
			restoredFromId: first.revisionId,
			spec: one?.spec,
			specHash: one?.specHash,
			createdBy: expect.any(String),
		});
		expect(three?.specHash).toBe(specHash(one?.spec as never));

		const row = await saved(svc.id);
		expect(row?.currentRevisionId).toBe(back.revisionId);
		expect(row?.spec).toEqual(one?.spec);
		expect(row?.spec.replicas).toBe(1);
		expect((await w.owner.caller.service.get({ id: svc.id })).currentRevision).toBe(3);
		expect(applies().at(-1)?.workload.spec.replicas).toBe(1);

		const entries = await w.h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.rollback"), eq(auditLog.resourceId, svc.id)));
		expect(entries).toHaveLength(1);
		expect(entries[0]?.metadata).toMatchObject({
			deploymentId: back.deploymentId,
			revision: 3,
			toRevision: 1,
		});
		expect((await logLines(w, back.deploymentId))[0]).toContain("copy of revision 1");

		const targets = await w.owner.caller.deployment.rollbackTargets({ serviceId: svc.id });
		expect(targets.items.map((t) => [t.revision, t.note, t.active])).toEqual([
			[3, "Rolled back to revision 1", true],
			[2, "", false],
			[1, "Created", false],
		]);
	});

	it("reuses the image the target last ran with, without building again", async () => {
		const { svc, first } = await twoRevisions("image", { source: gitSource() });
		expect(isLocalImage(first.image ?? "")).toBe(true);
		const builds = w.hub.callsOf("build.run").length;
		expect(builds).toBe(2);

		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		const done = await waitForDeployment(w, back.deploymentId);
		expect(done.status).toBe("succeeded");
		expect(done.image).toBe(first.image);
		expect(w.hub.callsOf("build.run")).toHaveLength(builds);
		expect(applies().at(-1)?.workload.image).toBe(first.image);
		const [copy] = await w.h.db.db
			.select()
			.from(serviceRevision)
			.where(eq(serviceRevision.id, back.revisionId));
		expect(copy?.image).toBe(first.image);

		// A rollback of a rollback still finds the original image: the copy is not the revision that ran first.
		const again = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		const second = await waitForDeployment(w, again.deploymentId);
		expect(second.status).toBe("succeeded");
		expect(second.image).toBe(first.image);
		expect(w.hub.callsOf("build.run")).toHaveLength(builds);
	});

	it("keeps the rolled-back spec for the next deploy instead of undoing it", async () => {
		const { svc, first } = await twoRevisions("sticky");
		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		await waitForDeployment(w, back.deploymentId);
		const count = (await revisions(svc.id)).length;

		const next = await deploy(svc.id);
		expect(next.done.status).toBe("succeeded");
		expect(next.queued.revisionId).toBe(back.revisionId);
		expect(next.queued.revision).toBe(3);
		expect(await revisions(svc.id)).toHaveLength(count);
		expect(applies().at(-1)?.workload.spec.replicas).toBe(1);
		expect((await saved(svc.id))?.spec.replicas).toBe(1);

		// An edit after the rollback builds on the rolled-back state, as the next revision.
		const row = await saved(svc.id);
		await w.owner.caller.service.update({
			id: svc.id,
			spec: { ...(row?.spec ?? svc.spec), env: { MODE: "after" } },
		});
		const later = await deploy(svc.id);
		expect(later.queued.revision).toBe(4);
		expect(applies().at(-1)?.workload.spec).toMatchObject({ replicas: 1, env: { MODE: "after" } });
	});

	it("refuses to roll back to the revision that is already saved and running", async () => {
		const svc = await createService(w, name("noop"));
		const only = await deploy(svc.id);
		expect(
			await codeOf(() =>
				w.owner.caller.service.rollback({ id: svc.id, revisionId: only.done.revisionId }),
			),
		).toBe("CONFLICT");
		expect(await revisions(svc.id)).toHaveLength(1);
		expect(
			await w.h.db.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "service.rollback"), eq(auditLog.resourceId, svc.id))),
		).toHaveLength(0);
	});

	it("redeploys a target that already is the saved revision without writing a copy", async () => {
		// The state an older rollback left behind: the saved spec is revision 1, revision 2 is what runs.
		const { svc, first } = await twoRevisions("legacy");
		await w.h.db.db
			.update(service)
			.set({ currentRevisionId: first.revisionId, spec: (await revisions(svc.id))[0]?.spec })
			.where(eq(service.id, svc.id));
		const back = await w.owner.caller.service.rollback({
			id: svc.id,
			revisionId: first.revisionId,
		});
		expect(back.revisionId).toBe(first.revisionId);
		expect((await waitForDeployment(w, back.deploymentId)).status).toBe("succeeded");
		expect(await revisions(svc.id)).toHaveLength(2);
		expect(applies().at(-1)?.workload.spec.replicas).toBe(1);
	});

	it("refuses a revision that never deployed and a revision of another service", async () => {
		const { svc } = await twoRevisions("never");
		const row = await saved(svc.id);
		const draft = await w.owner.caller.service.update({
			id: svc.id,
			spec: { ...(row?.spec ?? svc.spec), replicas: 5 },
		});
		expect(
			await codeOf(() =>
				w.owner.caller.service.rollback({ id: svc.id, revisionId: draft.currentRevisionId ?? "" }),
			),
		).toBe("BAD_REQUEST");
		const other = await createService(w, name("other"));
		const otherDeploy = await deploy(other.id);
		expect(
			await codeOf(() =>
				w.owner.caller.service.rollback({ id: svc.id, revisionId: otherDeploy.done.revisionId }),
			),
		).toBe("NOT_FOUND");
		expect((await saved(svc.id))?.spec.replicas).toBe(5);
	});

	it("refuses a revision that ran on another node than the service runs on now", async () => {
		const { svc, first } = await twoRevisions("elsewhere");
		const away = await w.h.addNode(w.orgId, name("away"));
		await w.h.db.db
			.update(node)
			.set({ capabilities: ["deploy"] })
			.where(eq(node.id, away));
		await w.h.db.db.update(service).set({ nodeId: away }).where(eq(service.id, svc.id));
		expect(
			await codeOf(() =>
				w.owner.caller.service.rollback({ id: svc.id, revisionId: first.revisionId }),
			),
		).toBe("BAD_REQUEST");
		expect(await revisions(svc.id)).toHaveLength(2);
	});

	it("needs the rollback permission", async () => {
		const { svc, first } = await twoRevisions("perm");
		const viewer = await w.h.addUser(w.orgId, "viewer");
		expect(
			await codeOf(() =>
				viewer.caller.service.rollback({ id: svc.id, revisionId: first.revisionId }),
			),
		).toBe("FORBIDDEN");
		expect(await revisions(svc.id)).toHaveLength(2);
	});
});
