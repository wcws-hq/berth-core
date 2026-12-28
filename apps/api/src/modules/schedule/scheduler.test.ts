import { schedule, scheduleRun, service } from "@wcws/db";
import type { ExecResult, Op } from "@wcws/shared";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { settleRuns } from "./runner";
import { ScheduleScheduler } from "./scheduler";

const MINUTE = 60_000;

const ok = (): ExecResult => ({
	exitCode: 0,
	outputTail: "ran\n",
	truncated: false,
	timedOut: false,
	durationMs: 5,
});

describe("schedule scheduler", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let serviceId: string;
	let clock: Date;
	let events: PlatformEvent[];
	let off: () => void;
	let counter = 0;

	const scheduler = (opts: ConstructorParameters<typeof ScheduleScheduler>[1] = {}) =>
		new ScheduleScheduler({ db: h.db.db, hub: () => hub, now: () => clock }, opts);
	const make = async (cron = "*/5 * * * *", over: Record<string, unknown> = {}) => {
		const s = await owner.caller.schedule.create({
			serviceId,
			name: `job-${++counter}`,
			cron,
			command: "echo hi",
			...over,
		});
		return s?.id ?? "";
	};
	const makeDue = (id: string, ago = MINUTE) =>
		h.db.db
			.update(schedule)
			.set({ nextRunAt: new Date(clock.getTime() - ago), enabled: true })
			.where(eq(schedule.id, id));
	const row = async (id: string) =>
		(await h.db.db.select().from(schedule).where(eq(schedule.id, id)))[0];
	const runs = (id: string) =>
		h.db.db
			.select()
			.from(scheduleRun)
			.where(eq(scheduleRun.scheduleId, id))
			.orderBy(desc(scheduleRun.startedAt), desc(scheduleRun.id));
	const execs = () => hub.callsOf("workload.exec");

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Ticks");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		const project = await owner.caller.project.create({ name: "Ledger" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "worker",
				spec: sampleSpec(nodeId),
			})
		).id;
	});
	afterAll(async () => {
		await settleRuns();
		installHub(null);
		await h.close();
	});
	beforeEach(async () => {
		clock = new Date("2026-03-10T10:00:00Z");
		hub.calls.length = 0;
		hub.setOnline(nodeId);
		events = [];
		off = onPlatformEvent((e) => {
			events.push(e);
		});
		hub.handle("workload.status", (_n, op: Op) =>
			op.kind === "workload.status"
				? op.refs.map((r) => ({
						workloadId: r.workloadId,
						phase: "running",
						readyReplicas: 1,
						desiredReplicas: 1,
						updatedAt: clock.toISOString(),
					}))
				: [],
		);
		hub.handle("workload.exec", () => ok());
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, serviceId));
		// Park every other schedule so each test only sees its own.
		await h.db.db.update(schedule).set({ enabled: false });
	});
	afterEach(() => off());

	it("runs a due schedule once, moves next_run_at to the next firing and records the run", async () => {
		const id = await make("*/5 * * * *");
		await makeDue(id, 30_000);
		expect(await scheduler().tick()).toBe(1);
		await settleRuns();
		const after = await row(id);
		expect(after?.lastRunAt?.toISOString()).toBe(clock.toISOString());
		expect(after?.nextRunAt?.toISOString()).toBe("2026-03-10T10:05:00.000Z");
		expect(after?.enabled).toBe(true);
		const [run] = await runs(id);
		expect(run).toMatchObject({
			status: "succeeded",
			trigger: "schedule",
			exitCode: 0,
			outputTail: "ran\n",
		});
		expect(run?.scheduledFor?.getTime()).toBe(clock.getTime() - 30_000);
		expect(execs()).toHaveLength(1);
		// Nothing is due until the clock reaches the new next_run_at.
		expect(await scheduler().tick()).toBe(0);
		clock = new Date("2026-03-10T10:05:00Z");
		expect(await scheduler().tick()).toBe(1);
		await settleRuns();
		expect(execs()).toHaveLength(2);
	});

	it("ignores schedules that are not due or are disabled", async () => {
		const later = await make();
		await h.db.db
			.update(schedule)
			.set({ nextRunAt: new Date(clock.getTime() + MINUTE), enabled: true })
			.where(eq(schedule.id, later));
		const disabled = await make();
		await makeDue(disabled);
		await h.db.db.update(schedule).set({ enabled: false }).where(eq(schedule.id, disabled));
		expect(await scheduler().tick()).toBe(0);
		expect(await runs(later)).toHaveLength(0);
		expect(await runs(disabled)).toHaveLength(0);
	});

	it("resumes from the persisted next_run_at in a brand new scheduler instance", async () => {
		const id = await make();
		await makeDue(id);
		await scheduler().tick();
		await settleRuns();
		const persisted = (await row(id))?.nextRunAt;
		expect(persisted).not.toBeNull();
		const fresh = scheduler();
		clock = new Date((persisted as Date).getTime());
		expect(await fresh.tick()).toBe(1);
		await settleRuns();
	});

	it("records a missed firing as skipped instead of replaying it", async () => {
		const id = await make("0 * * * *");
		await makeDue(id, 3 * 60 * MINUTE);
		expect(await scheduler().tick()).toBe(0);
		await settleRuns();
		const all = await runs(id);
		expect(all).toHaveLength(1);
		const [only] = all;
		expect(only).toMatchObject({ status: "skipped", trigger: "schedule" });
		expect(only?.error).toMatch(/^Missed the run scheduled for 2026-03-10T07:00:00\.000Z/);
		expect(execs()).toHaveLength(0);
		expect((await row(id))?.nextRunAt?.toISOString()).toBe("2026-03-10T11:00:00.000Z");
		// A missed firing is not a failure to announce.
		expect(events.filter((e) => e.kind === "schedule.failed")).toHaveLength(0);
	});

	it("honours a custom missed-run grace", async () => {
		const id = await make();
		await makeDue(id, 10 * MINUTE);
		expect(await scheduler({ missedGraceMs: 30 * MINUTE }).tick()).toBe(1);
		await settleRuns();
	});

	it("skips a firing while the previous run is still running", async () => {
		const id = await make();
		await h.db.db.insert(scheduleRun).values({
			id: `srn_busy_${counter}`,
			organizationId: orgId,
			scheduleId: id,
			serviceId,
			status: "running",
			trigger: "schedule",
			startedAt: new Date(clock.getTime() - MINUTE),
		});
		await makeDue(id, 10_000);
		expect(await scheduler().tick()).toBe(0);
		const skipped = (await runs(id)).find((r) => r.status === "skipped");
		expect(skipped?.error).toBe("Skipped: the previous run is still running.");
		expect(execs()).toHaveLength(0);
		expect((await row(id))?.nextRunAt?.getTime()).toBeGreaterThan(clock.getTime());
	});

	it("records a skipped run for a stopped service", async () => {
		const id = await make();
		await h.db.db.update(service).set({ desiredState: "stopped" }).where(eq(service.id, serviceId));
		await makeDue(id, 10_000);
		expect(await scheduler().tick()).toBe(0);
		expect((await runs(id))[0]).toMatchObject({ status: "skipped" });
		expect((await runs(id))[0]?.error).toMatch(/service is stopped/);
		expect(execs()).toHaveLength(0);
	});

	it("disables a schedule whose cron can no longer be evaluated", async () => {
		const id = await make();
		await h.db.db.update(schedule).set({ cron: "not a cron" }).where(eq(schedule.id, id));
		await makeDue(id, 10_000);
		expect(await scheduler().tick()).toBe(0);
		const after = await row(id);
		expect(after).toMatchObject({ enabled: false, nextRunAt: null });
		expect((await runs(id))[0]?.error).toMatch(/no longer valid/);
	});

	it("announces failed runs on the event bus", async () => {
		const id = await make();
		hub.handle("workload.exec", () => ({ ...ok(), exitCode: 2 }));
		await makeDue(id, 10_000);
		await scheduler().tick();
		await settleRuns();
		expect(events.filter((e) => e.kind === "schedule.failed")).toEqual([
			expect.objectContaining({ scheduleId: id, serviceId, organizationId: orgId }),
		]);
	});

	describe("leader election", () => {
		it("does nothing while another instance holds the advisory lock, and works again once it is released", async () => {
			const id = await make();
			await makeDue(id, 10_000);
			const held = Promise.withResolvers<void>();
			const locked = Promise.withResolvers<void>();
			const other = h.db.db.transaction(async (tx) => {
				await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wcws.schedule.scheduler'))`);
				locked.resolve();
				await held.promise;
			});
			await locked.promise;
			expect(await scheduler().tick()).toBe(0);
			expect(await runs(id)).toHaveLength(0);
			expect(execs()).toHaveLength(0);
			held.resolve();
			await other;
			expect(await scheduler().tick()).toBe(1);
			await settleRuns();
			expect(await runs(id)).toHaveLength(1);
		});

		it("claims every due schedule exactly once when several instances tick at the same time", async () => {
			const ids = await Promise.all([make(), make(), make(), make()]);
			for (const id of ids) await makeDue(id, 10_000);
			const started = await Promise.all([
				scheduler().tick(),
				scheduler().tick(),
				scheduler().tick(),
			]);
			await settleRuns();
			expect(started.reduce((a, b) => a + b, 0)).toBe(4);
			for (const id of ids) expect(await runs(id)).toHaveLength(1);
			expect(execs()).toHaveLength(4);
		});

		it("takes only a batch per tick and leaves the rest for the next one", async () => {
			const ids = await Promise.all([make(), make(), make()]);
			for (const id of ids) await makeDue(id, 10_000);
			expect(await scheduler({ batch: 2 }).tick()).toBe(2);
			expect(await scheduler({ batch: 2 }).tick()).toBe(1);
			await settleRuns();
			expect(execs()).toHaveLength(3);
		});
	});

	it("fails a run that has been running past its timeout and tells the event bus", async () => {
		const id = await make("*/5 * * * *", { timeoutSec: 60 });
		const started = new Date(clock.getTime() - 10 * MINUTE);
		await h.db.db.insert(scheduleRun).values({
			id: `srn_stale_${counter}`,
			organizationId: orgId,
			scheduleId: id,
			serviceId,
			status: "running",
			trigger: "schedule",
			startedAt: started,
		});
		await scheduler().tick();
		const [stale] = await runs(id);
		expect(stale).toMatchObject({ status: "failed" });
		expect(stale?.error).toMatch(/^Interrupted/);
		expect(events.some((e) => e.kind === "schedule.failed" && e.runId === stale?.id)).toBe(true);
	});

	it("keeps a recent running row alive: the timeout plus a margin has not passed", async () => {
		const id = await make("*/5 * * * *", { timeoutSec: 600 });
		await h.db.db.insert(scheduleRun).values({
			id: `srn_alive_${counter}`,
			organizationId: orgId,
			scheduleId: id,
			serviceId,
			status: "running",
			trigger: "schedule",
			startedAt: new Date(clock.getTime() - 10 * MINUTE),
		});
		await scheduler().tick();
		expect((await runs(id))[0]?.status).toBe("running");
	});

	it("stops cleanly after start", async () => {
		const s = scheduler({ tickMs: 5 * MINUTE });
		s.start();
		await s.stop();
	});
});
