import { access } from "node:fs/promises";
import { join } from "node:path";
import { backupRun, backupSchedule } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { applyRetention, reapStaleRuns, STALE_RUN_MS, settleBackups } from "./runner";
import { BackupScheduler } from "./scheduler";
import { runtimeOf } from "./service";
import { type FakeAgentState, installFakeAgent } from "./testing";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("backup scheduler", () => {
	let h: Harness;
	let hub: FakeHub;
	let agent: FakeAgentState;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let dbId: string;
	let targetId: string;
	let scheduleId: string;
	let clock: Date;

	const scheduler = (opts: ConstructorParameters<typeof BackupScheduler>[1] = {}) =>
		new BackupScheduler(runtimeOf({ deps: h.deps }), { now: () => clock, ...opts });
	const runs = () =>
		h.db.db
			.select()
			.from(backupRun)
			.where(eq(backupRun.serviceId, dbId))
			.orderBy(desc(backupRun.startedAt), desc(backupRun.id));
	const makeDue = (ago = MINUTE) =>
		h.db.db
			.update(backupSchedule)
			.set({ nextRunAt: new Date(clock.getTime() - ago), enabled: true })
			.where(eq(backupSchedule.id, scheduleId));
	const schedule = async () =>
		(await h.db.db.select().from(backupSchedule).where(eq(backupSchedule.id, scheduleId)))[0];

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Scheduler");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		agent = installFakeAgent(hub, h.dataDir);
		setDeployEngine(new RecordingEngine(h.db.db));
		const project = await owner.caller.project.create({ name: "Ledger" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		dbId = (
			await owner.caller.database.create({
				environmentId: env.id,
				nodeId,
				engine: "postgres",
				name: "ledger",
			})
		).id;
		targetId = (
			await owner.caller.backup.destination.create({
				kind: "local",
				name: "nightly",
				path: "nightly",
			})
		).id;
	});
	afterAll(async () => {
		await settleBackups();
		setDeployEngine(null);
		installHub(null);
		await h.close();
	});
	beforeEach(async () => {
		clock = new Date();
		agent.failNextRun = null;
		agent.failNextDelete = null;
		await h.db.db.delete(backupRun).where(eq(backupRun.serviceId, dbId));
		await h.db.db.delete(backupSchedule).where(eq(backupSchedule.serviceId, dbId));
		scheduleId = (
			await owner.caller.backup.schedule.upsert({
				serviceId: dbId,
				targetId,
				cron: "0 3 * * *",
				retentionCount: 3,
			})
		).id;
	});

	it("does nothing while no schedule is due", async () => {
		expect(await scheduler().tick()).toBe(0);
		expect(await runs()).toHaveLength(0);
	});

	it("runs a due schedule once, advances it, and records a scheduled run and its audit entry", async () => {
		await makeDue();
		expect(await scheduler().tick()).toBe(1);
		await settleBackups();

		const [run] = await runs();
		expect(run).toMatchObject({
			status: "succeeded",
			trigger: "schedule",
			scheduleId,
			createdBy: null,
		});
		expect(run?.objectKey).toMatch(/\.dump\.age$/);
		const after = await schedule();
		expect(after?.lastRunAt?.getTime()).toBe(clock.getTime());
		expect((after?.nextRunAt?.getTime() ?? 0) > clock.getTime()).toBe(true);
		expect(after?.nextRunAt?.getUTCHours()).toBe(3);

		const trail = await owner.caller.audit.list({ action: "backup.run", resourceId: dbId });
		expect(
			trail.items.some(
				(a) =>
					a.actorType === "system" &&
					a.metadata.trigger === "schedule" &&
					a.metadata.runId === run?.id,
			),
		).toBe(true);

		// Not due any more: the next tick starts nothing.
		expect(await scheduler().tick()).toBe(0);
		expect(await runs()).toHaveLength(1);
	});

	it("never runs a schedule twice when two scheduler instances tick together", async () => {
		await makeDue();
		const before = agent.runs.length;
		const [a, b, c] = await Promise.all([
			scheduler().tick(),
			scheduler().tick(),
			scheduler().tick(),
		]);
		await settleBackups();
		expect(a + b + c).toBe(1);
		expect(agent.runs.length - before).toBe(1);
		expect(await runs()).toHaveLength(1);
	});

	it("leaves everything to the instance that holds the advisory lock", async () => {
		await makeDue();
		const before = agent.runs.length;
		const second = scheduler();
		// Another API instance is mid-tick: its transaction holds the scheduler lock.
		const startedByFollower = await h.db.db.transaction(async (tx) => {
			await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wcws.backup.scheduler'))`);
			return second.tick();
		});
		expect(startedByFollower).toBe(0);
		expect(await runs()).toHaveLength(0);
		expect(agent.runs.length).toBe(before);
		// The leader released the lock; the follower now takes over, and the work was not lost.
		expect(await second.tick()).toBe(1);
		await settleBackups();
		expect(await runs()).toHaveLength(1);
	});

	it("resumes after a restart: a fresh instance picks up what came due while the API was down", async () => {
		await makeDue(3 * HOUR);
		const restarted = scheduler();
		expect(await restarted.tick()).toBe(1);
		await settleBackups();
		const rows = await runs();
		expect(rows).toHaveLength(2);
		const missed = rows.find((r) => r.status === "failed");
		expect(missed?.error).toMatch(/Missed the run scheduled for .*control plane was not running/);
		expect(missed?.trigger).toBe("schedule");
		const caughtUp = rows.find((r) => r.status === "succeeded");
		expect(caughtUp?.objectKey).not.toBeNull();
		// Only one catch-up, however many occurrences were missed.
		expect(agent.runs.filter((r) => r.backupRunId === caughtUp?.id)).toHaveLength(1);
	});

	it("does not call a short delay a miss", async () => {
		await makeDue(30_000);
		await scheduler().tick();
		await settleBackups();
		expect((await runs()).map((r) => r.status)).toEqual(["succeeded"]);
	});

	it("records the failure of a scheduled backup", async () => {
		agent.failNextRun = new AppError("RUNTIME_ERROR", "pg_dump exited with code 2: out of disk");
		await makeDue();
		await scheduler().tick();
		await settleBackups();
		const [run] = await runs();
		expect(run).toMatchObject({ status: "failed", trigger: "schedule" });
		expect(run?.error).toContain("out of disk");
		// The schedule keeps going.
		expect((await schedule())?.enabled).toBe(true);
	});

	it("records an offline node as a failed run", async () => {
		hub.setOnline(nodeId, false);
		try {
			await makeDue();
			await scheduler().tick();
			await settleBackups();
		} finally {
			hub.setOnline(nodeId);
		}
		const [run] = await runs();
		expect(run?.status).toBe("failed");
		expect(run?.error).toMatch(/offline/i);
	});

	it("skips an occurrence while the previous backup is still running", async () => {
		await h.db.db.insert(backupRun).values({
			id: "brn_stillrunning00000",
			organizationId: orgId,
			serviceId: dbId,
			targetId,
			status: "running",
			startedAt: new Date(clock.getTime() - HOUR),
		});
		await makeDue();
		expect(await scheduler().tick()).toBe(0);
		const rows = await runs();
		expect(rows.find((r) => r.id !== "brn_stillrunning00000")?.error).toMatch(
			/Skipped: the previous backup/,
		);
		expect(agent.runs.some((r) => r.backupRunId === "brn_stillrunning00000")).toBe(false);
	});

	it("fails runs that can no longer be alive and lets the next backup through", async () => {
		const old = new Date(clock.getTime() - STALE_RUN_MS - HOUR);
		await h.db.db.insert(backupRun).values({
			id: "brn_abandoned0000000",
			organizationId: orgId,
			serviceId: dbId,
			targetId,
			status: "running",
			startedAt: old,
		});
		await makeDue();
		expect(await scheduler().tick()).toBe(1);
		await settleBackups();
		const rows = await runs();
		expect(rows.find((r) => r.id === "brn_abandoned0000000")).toMatchObject({ status: "failed" });
		expect(rows.find((r) => r.id === "brn_abandoned0000000")?.error).toMatch(/Interrupted/);
		expect(rows.some((r) => r.status === "succeeded")).toBe(true);
		expect(await reapStaleRuns(h.db.db, clock)).toBe(0);
	});

	it("disables a schedule whose stored expression is no longer valid, and says why", async () => {
		await h.db.db
			.update(backupSchedule)
			.set({ cron: "garbage", nextRunAt: new Date(clock.getTime() - MINUTE) })
			.where(eq(backupSchedule.id, scheduleId));
		expect(await scheduler().tick()).toBe(0);
		expect((await schedule())?.enabled).toBe(false);
		expect((await runs())[0]?.error).toMatch(/cron expression is no longer valid/);
	});

	it("does not run disabled schedules", async () => {
		await owner.caller.backup.schedule.upsert({
			serviceId: dbId,
			targetId,
			cron: "0 3 * * *",
			enabled: false,
		});
		await h.db.db
			.update(backupSchedule)
			.set({ nextRunAt: new Date(clock.getTime() - MINUTE) })
			.where(eq(backupSchedule.id, scheduleId));
		expect(await scheduler().tick()).toBe(0);
		expect(await runs()).toHaveLength(0);
	});

	it("stop() ends the tick in progress without waiting for dumps that are already running", async () => {
		await makeDue();
		const s = scheduler({ tickMs: 3_600_000 });
		s.start();
		await s.stop();
		// The claim committed before stop() returned; the dump itself finishes on its own.
		expect(await runs()).toHaveLength(1);
		await settleBackups();
		expect((await runs())[0]?.status).toBe("succeeded");
		expect(await s.tick()).toBe(0);
	});

	describe("retention", () => {
		const exists = (key: string | null) =>
			access(join(h.dataDir, "backups", "nightly", key ?? "")).then(
				() => true,
				() => false,
			);

		it("keeps the newest N backups of a schedule and deletes older objects and rows", async () => {
			const s = scheduler();
			const keys: Array<string | null> = [];
			for (let i = 0; i < 5; i++) {
				clock = new Date(clock.getTime() + 2 * DAY);
				await makeDue();
				expect(await s.tick()).toBe(1);
				await settleBackups();
				keys.push((await runs())[0]?.objectKey ?? null);
			}
			const rows = await runs();
			expect(rows.filter((r) => r.status === "succeeded")).toHaveLength(3);
			expect(rows.map((r) => r.objectKey).sort()).toEqual(keys.slice(2).sort());
			for (const key of keys.slice(0, 2)) expect(await exists(key)).toBe(false);
			for (const key of keys.slice(2)) expect(await exists(key)).toBe(true);
			const trail = await owner.caller.audit.list({
				action: "backup.delete",
				resourceId: dbId,
				limit: 20,
			});
			expect(
				trail.items.some((a) => a.actorType === "system" && a.metadata.reason === "retention"),
			).toBe(true);
		});

		it("also drops backups older than the retention days, but never the newest one", async () => {
			await owner.caller.backup.schedule.upsert({
				serviceId: dbId,
				targetId,
				cron: "0 3 * * *",
				retentionCount: 10,
				retentionDays: 30,
			});
			const s = scheduler();
			for (let i = 0; i < 3; i++) {
				clock = new Date(clock.getTime() + HOUR);
				await makeDue();
				await s.tick();
				await settleBackups();
			}
			const before = await runs();
			expect(before.filter((r) => r.status === "succeeded")).toHaveLength(3);
			// Age every backup beyond the window: the newest still survives.
			await h.db.db
				.update(backupRun)
				.set({ startedAt: sql`started_at - interval '90 days'` })
				.where(and(eq(backupRun.serviceId, dbId), eq(backupRun.status, "succeeded")));
			const pruned = await applyRetention(runtimeOf({ deps: h.deps }), scheduleId);
			expect(pruned).toBe(2);
			const after = (await runs()).filter((r) => r.status === "succeeded");
			expect(after).toHaveLength(1);
			expect(after[0]?.id).toBe(before[0]?.id);
		});

		it("keeps a row whose object could not be deleted and retries on the next pass", async () => {
			const s = scheduler();
			for (let i = 0; i < 4; i++) {
				clock = new Date(clock.getTime() + 2 * DAY);
				if (i === 3) {
					// The node cannot delete the expired object this time.
					agent.failNextDelete = new AppError("RUNTIME_ERROR", "disk busy");
				}
				await makeDue();
				await s.tick();
				await settleBackups();
			}
			expect((await runs()).filter((r) => r.status === "succeeded")).toHaveLength(4);
			expect(await applyRetention(runtimeOf({ deps: h.deps }), scheduleId)).toBe(1);
			expect((await runs()).filter((r) => r.status === "succeeded")).toHaveLength(3);
		});

		it("does not touch manual backups", async () => {
			const manual = await owner.caller.backup.run({ serviceId: dbId, targetId });
			await settleBackups();
			const s = scheduler();
			for (let i = 0; i < 5; i++) {
				clock = new Date(clock.getTime() + 2 * DAY);
				await makeDue();
				await s.tick();
				await settleBackups();
			}
			expect((await runs()).some((r) => r.id === manual.id && r.status === "succeeded")).toBe(true);
		});
	});
});
