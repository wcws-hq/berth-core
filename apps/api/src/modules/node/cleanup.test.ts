import { auditLog, node, nodeCleanupRun, nodeCleanupSchedule } from "@wcws/db";
import { AppError, type Op, type PruneResult } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { runtimeOf, settleCleanups } from "./cleanup";
import { CleanupScheduler } from "./cleanup-scheduler";

const targets = {
	untaggedImages: true,
	danglingImages: true,
	unusedImages: false,
	buildCache: false,
	stoppedContainers: true,
	unusedVolumes: false,
};

const result = (dryRun: boolean): PruneResult => ({
	dryRun,
	reclaimedBytes: 4096,
	reclaimedMaxBytes: 8192,
	measured: !dryRun,
	images: [{ id: "sha256:aa", name: "app:1", sizeBytes: 4096 }],
	containers: [],
	volumes: [],
	buildCache: null,
	failed: [],
	truncated: false,
});

describe("node cleanup", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let orgId: string;
	let nodeId: string;
	let k8sNodeId: string;
	const sent: Op[] = [];
	const events: PlatformEvent[] = [];
	let fail: AppError | null = null;
	let unmeasuredNote: string | null = null;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Cleanup");
		owner = await h.addUser(orgId, "owner");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		nodeId = await h.addNode(orgId);
		k8sNodeId = await h.addNode(orgId, "kube");
		await h.db.db.update(node).set({ runtime: "kubernetes" }).where(eq(node.id, k8sNodeId));
		hub = new FakeHub().setOnline(nodeId).setOnline(k8sNodeId);
		hub.handle("node.prune", async (_n, op) => {
			if (op.kind !== "node.prune") throw new Error("unexpected op");
			sent.push(op);
			if (fail) throw fail;
			if (unmeasuredNote)
				return { ...result(op.dryRun), measured: false, measuredNote: unmeasuredNote };
			return result(op.dryRun);
		});
		installHub(hub);
		onPlatformEvent((e) => {
			events.push(e);
		});
	});
	afterAll(async () => {
		await h.close();
	});

	it("previews with a dry run and records nothing", async () => {
		const out = await owner.caller.node.prune({ id: nodeId, targets, dryRun: true });
		expect(out.runId).toBeNull();
		expect(out.preview?.images).toHaveLength(1);
		expect(sent.at(-1)).toMatchObject({ kind: "node.prune", dryRun: true });
		expect(await h.db.db.select().from(nodeCleanupRun)).toHaveLength(0);
	});

	it("needs node:update, an org match and at least one target", async () => {
		expect(await codeOf(() => viewer.caller.node.prune({ id: nodeId, targets }))).toBe("FORBIDDEN");
		expect(await codeOf(() => outsider.caller.node.prune({ id: nodeId, targets }))).toBe(
			"NOT_FOUND",
		);
		const none = {
			...targets,
			untaggedImages: false,
			danglingImages: false,
			stoppedContainers: false,
		};
		expect(await codeOf(() => owner.caller.node.prune({ id: nodeId, targets: none }))).toBe(
			"BAD_REQUEST",
		);
	});

	it("refuses unused volumes without confirm, build cache without the capability, and Kubernetes", async () => {
		const volumes = { ...targets, unusedVolumes: true };
		expect(await codeOf(() => owner.caller.node.prune({ id: nodeId, targets: volumes }))).toBe(
			"BAD_REQUEST",
		);
		expect(
			await codeOf(() =>
				owner.caller.node.prune({ id: nodeId, targets: { ...targets, buildCache: true } }),
			),
		).toBe("BAD_REQUEST");
		expect(await codeOf(() => owner.caller.node.prune({ id: k8sNodeId, targets }))).toBe(
			"BAD_REQUEST",
		);
	});

	it("runs a prune in the background, audits it, announces it and keeps history", async () => {
		const started = await owner.caller.node.prune({ id: nodeId, targets });
		expect(started.runId).not.toBeNull();
		await settleCleanups();
		const runs = await owner.caller.node.cleanupRuns({ id: nodeId });
		expect(runs.items[0]).toMatchObject({
			status: "succeeded",
			trigger: "manual",
			reclaimedBytes: 4096,
			summary: { images: 1, measured: true },
		});
		expect(events.some((e) => e.kind === "cleanup.completed")).toBe(true);
		const audits = await h.db.db.select().from(auditLog).where(eq(auditLog.action, "node.prune"));
		expect(audits.length).toBeGreaterThanOrEqual(2);
		expect(await codeOf(() => outsider.caller.node.cleanupRuns({ id: nodeId }))).toBe("NOT_FOUND");
	});

	it("records a failed run and a cleanup.failed event", async () => {
		fail = new AppError("RUNTIME_ERROR", "docker said no");
		await owner.caller.node.prune({ id: nodeId, targets });
		await settleCleanups();
		fail = null;
		const last = (
			await h.db.db.select().from(nodeCleanupRun).orderBy(desc(nodeCleanupRun.startedAt))
		)[0];
		expect(last).toMatchObject({ status: "failed", error: "docker said no" });
		expect(events.some((e) => e.kind === "cleanup.failed")).toBe(true);
	});

	it("saves one schedule per node, requires confirm for volumes, and the scheduler runs it once", async () => {
		const volumes = { ...targets, unusedVolumes: true };
		expect(
			await codeOf(() =>
				owner.caller.node.setCleanupSchedule({ id: nodeId, cron: "0 3 * * *", targets: volumes }),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() =>
				owner.caller.node.setCleanupSchedule({ id: nodeId, cron: "* * * * *", targets }),
			),
		).toBe("BAD_REQUEST");
		const saved = await owner.caller.node.setCleanupSchedule({
			id: nodeId,
			cron: "0 3 * * *",
			targets,
		});
		expect(saved.nextRunAt).not.toBeNull();
		await owner.caller.node.setCleanupSchedule({
			id: nodeId,
			cron: "30 4 * * *",
			targets,
			enabled: false,
		});
		expect(await h.db.db.select().from(nodeCleanupSchedule)).toHaveLength(1);

		await owner.caller.node.setCleanupSchedule({ id: nodeId, cron: "0 3 * * *", targets });
		const now = new Date();
		await h.db.db
			.update(nodeCleanupSchedule)
			.set({ nextRunAt: new Date(now.getTime() - 1000) })
			.where(eq(nodeCleanupSchedule.nodeId, nodeId));
		const scheduler = new CleanupScheduler(runtimeOf({ deps: h.deps }));
		expect(await scheduler.tick()).toBe(1);
		await settleCleanups();
		expect(await scheduler.tick()).toBe(0);
		const runs = await owner.caller.node.cleanupRuns({ id: nodeId });
		expect(runs.items[0]).toMatchObject({ trigger: "schedule", status: "succeeded" });
	});

	it("skips a firing while the node is offline", async () => {
		hub.setOnline(nodeId, false);
		await h.db.db
			.update(nodeCleanupSchedule)
			.set({ nextRunAt: new Date(Date.now() - 1000), enabled: true })
			.where(eq(nodeCleanupSchedule.nodeId, nodeId));
		const scheduler = new CleanupScheduler(runtimeOf({ deps: h.deps }));
		expect(await scheduler.tick()).toBe(0);
		const last = (await owner.caller.node.cleanupRuns({ id: nodeId })).items[0];
		expect(last).toMatchObject({ status: "skipped", error: "Skipped: the node was offline." });
		hub.setOnline(nodeId);
	});

	it("reads a schedule saved before untagged images existed as not asking for them", async () => {
		const { untaggedImages: _missing, ...stored } = targets;
		await h.db.db
			.update(nodeCleanupSchedule)
			.set({ targets: stored, nextRunAt: new Date(Date.now() - 1000), enabled: true })
			.where(eq(nodeCleanupSchedule.nodeId, nodeId));
		const shown = await owner.caller.node.cleanupSchedule({ id: nodeId });
		expect(shown?.targets.untaggedImages).toBe(false);
		const before = sent.length;
		const scheduler = new CleanupScheduler(runtimeOf({ deps: h.deps }));
		expect(await scheduler.tick()).toBe(1);
		await settleCleanups();
		expect(sent).toHaveLength(before + 1);
		expect(sent.at(-1)).toMatchObject({
			kind: "node.prune",
			targets: { untaggedImages: false, danglingImages: true },
		});
		const last = (await owner.caller.node.cleanupRuns({ id: nodeId })).items[0];
		expect(last?.targets.untaggedImages).toBe(false);
	});

	it("keeps why a run could not measure the freed space on the run record", async () => {
		unmeasuredNote =
			"Docker's data directory is not on this machine, so the freed space was not measured.";
		try {
			await owner.caller.node.prune({ id: nodeId, targets });
			await settleCleanups();
		} finally {
			unmeasuredNote = null;
		}
		const run = (await owner.caller.node.cleanupRuns({ id: nodeId })).items[0];
		expect(run).toMatchObject({
			status: "succeeded",
			reclaimedBytes: 4096,
			summary: { measured: false, measuredNote: expect.stringContaining("not measured") },
		});
	});
});
