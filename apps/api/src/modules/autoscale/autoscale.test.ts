import {
	autoscaleDecision,
	autoscaleState,
	deployment,
	metricSample,
	node,
	requestLog,
	service,
} from "@wcws/db";
import { AppError, newId, type Op, type WorkloadStatus } from "@wcws/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { buildEventContext } from "../notification/messages";
import { type AutoscaleRuntime, executeScale } from "./actions";
import { replicasForNextDeploy, resetAfterDeploy } from "./deploy-hooks";
import { AutoscaleLoop, onNodeStatus } from "./loop";
import { HISTORY_ROWS_PER_SERVICE, pruneDecisions, recordDecision } from "./store";

const MIN = 60_000;
const START = new Date("2026-03-10T10:00:00Z");

type Scaled = Extract<Op, { kind: "workload.scale" }>;

describe("autoscale loop", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let envId: string;
	let clock: Date;
	let events: PlatformEvent[];
	let off: () => void;
	let counter = 0;

	const rt = (): AutoscaleRuntime => ({ db: h.db.db, hub: () => hub, now: () => clock });
	const loop = () => new AutoscaleLoop(rt());
	const at = (ms: number) => new Date(clock.getTime() + ms);
	const scales = () => hub.callsOf("workload.scale").map((c) => (c.op as Scaled).replicas);
	const eventKinds = () => events.map((e) => e.kind);

	const status = (id: string, ready: number, desired = ready, over: Partial<WorkloadStatus> = {}) =>
		({
			workloadId: id,
			phase: "running",
			readyReplicas: ready,
			desiredReplicas: desired,
			updatedAt: clock.toISOString(),
			...over,
		}) satisfies WorkloadStatus;

	/** Create a service with `scaling`, mark it deployed an hour ago and report it running with `replicas`. */
	const make = async (
		scaling: Record<string, unknown>,
		replicas = 1,
		over: Record<string, unknown> = {},
	) => {
		const n = ++counter;
		const created = await owner.caller.service.create({
			environmentId: envId,
			name: `svc-${n}`,
			spec: sampleSpec(nodeId, {
				replicas,
				domains: [{ host: `app${n}.example.com`, port: 80 }],
				scaling,
				...over,
			}),
		});
		await h.db.db.insert(deployment).values({
			id: newId("dep"),
			organizationId: orgId,
			serviceId: created.id,
			revisionId: created.currentRevisionId ?? "",
			status: "succeeded",
			nodeId,
			finishedAt: at(-60 * MIN),
		});
		hub.emitStatus(nodeId, status(created.id, replicas));
		return created.id;
	};

	/** Heartbeat samples at 10 s steps over the last `seconds`, summed over replicas. */
	const feed = async (id: string, perReplicaSharePct: number, replicas: number, seconds = 90) => {
		const cpu = (perReplicaSharePct / 100) * 50 * replicas;
		const rows = [];
		for (let s = seconds; s >= 0; s -= 10) {
			rows.push({
				organizationId: orgId,
				nodeId,
				serviceId: id,
				ts: at(-s * 1000),
				cpuPercent: cpu,
				memoryBytes: 100 * 1024 * 1024,
			});
		}
		await h.db.db.insert(metricSample).values(rows);
	};
	const clearFeed = () => h.db.db.delete(metricSample);

	const request = (id: string, over: Partial<typeof requestLog.$inferInsert> = {}) =>
		h.db.db.insert(requestLog).values({
			organizationId: orgId,
			nodeId,
			serviceId: id,
			ts: at(-2 * MIN),
			host: "app.example.com",
			method: "GET",
			path: "/",
			status: 200,
			durationMs: 12,
			bytes: 100,
			clientIp: "203.0.113.0",
			router: "r",
			...over,
		});

	const state = async (id: string) =>
		(await h.db.db.select().from(autoscaleState).where(eq(autoscaleState.serviceId, id)))[0];
	const decisions = (id: string) =>
		h.db.db
			.select()
			.from(autoscaleDecision)
			.where(eq(autoscaleDecision.serviceId, id))
			.orderBy(autoscaleDecision.id);

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Scalers");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		await h.db.db
			.update(node)
			.set({ capabilities: ["deploy", "sleep"] })
			.where(eq(node.id, nodeId));
		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		const project = await owner.caller.project.create({ name: "Shop" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
	});
	afterAll(async () => {
		installHub(null);
		await h.close();
	});
	beforeEach(async () => {
		clock = new Date(START);
		hub.calls.length = 0;
		hub.setOnline(nodeId);
		events = [];
		off = onPlatformEvent((e) => {
			events.push(e);
		});
		// The node answers a scale by running that many replicas.
		hub.handle("workload.scale", (n, op) => {
			const o = op as Scaled;
			const next = status(
				o.ref.workloadId,
				o.replicas,
				o.replicas,
				o.replicas === 0 ? { phase: "stopped", asleep: true } : {},
			);
			hub.emitStatus(n, next);
			return next;
		});
		await clearFeed();
		await h.db.db.delete(requestLog);
		// Park every service of earlier tests so each test sees only its own.
		await h.db.db.update(service).set({ desiredState: "stopped" });
	});
	afterEach(() => off());

	it("scales up from heartbeat CPU and records the decision with its numbers", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 140, 1);
		expect(await loop().tick()).toBe(1);
		expect(scales()).toEqual([2]);
		const row = await state(id);
		expect(row).toMatchObject({ state: "awake", currentReplicas: 2, retryAfter: null });
		const [d] = await decisions(id);
		expect(d).toMatchObject({
			trigger: "auto",
			action: "scale_up",
			fromReplicas: 1,
			toReplicas: 2,
		});
		expect(d?.signals?.cpuPercent).toBe(140);
		expect(d?.reason).toContain("CPU 140%");
		expect(eventKinds()).toContain("autoscale.scaled");
	});

	it("respects the cooldown, then scales up again once it has passed", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 140, 1);
		await loop().tick();
		hub.calls.length = 0;
		clock = at(20_000);
		await feed(id, 140, 2);
		expect(await loop().tick()).toBe(0);
		clock = at(60_000);
		await feed(id, 140, 2);
		expect(await loop().tick()).toBe(1);
		expect(scales()).toEqual([4]);
	});

	it("scales down after a quiet window and the cooldown", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } }, 3);
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 10, 3);
		expect(await loop().tick()).toBe(1);
		expect(scales()).toEqual([2]);
		const [d] = await decisions(id);
		expect(d?.action).toBe("scale_down");
		expect(eventKinds()).toContain("autoscale.scaled");
	});

	it("leaves a service alone while a deployment is queued or running, or a canary is held", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 140, 1);
		for (const status of ["queued", "building", "deploying", "healthcheck"]) {
			const dep = newId("dep");
			const svc = (await h.db.db.select().from(service).where(eq(service.id, id)))[0];
			await h.db.db.insert(deployment).values({
				id: dep,
				organizationId: orgId,
				serviceId: id,
				revisionId: svc?.currentRevisionId ?? "",
				status,
			});
			expect(await loop().tick()).toBe(0);
			await h.db.db.update(deployment).set({ status: "failed" }).where(eq(deployment.id, dep));
		}
		expect(scales()).toEqual([]);
		expect(await loop().tick()).toBe(1);
	});

	it("does nothing without metrics, with unready replicas, or while the node is offline", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } }, 2);
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		expect(await loop().tick()).toBe(0);
		await feed(id, 140, 2);
		hub.emitStatus(nodeId, status(id, 1, 2, { phase: "degraded" }));
		expect(await loop().tick()).toBe(0);
		hub.emitStatus(nodeId, status(id, 2));
		hub.setOnline(nodeId, false);
		expect(await loop().tick()).toBe(0);
		expect(scales()).toEqual([]);
	});

	it("puts an idle service to sleep, announces it and marks it asleep", async () => {
		const id = await make({ sleep: { enabled: true, idleMinutes: 5 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		expect(await loop().tick()).toBe(1);
		expect(scales()).toEqual([0]);
		expect(await state(id)).toMatchObject({ state: "asleep", currentReplicas: 0 });
		const [d] = await decisions(id);
		expect(d).toMatchObject({ trigger: "auto", action: "sleep", fromReplicas: 1, toReplicas: 0 });
		expect(d?.signals?.idleMinutes).toBeGreaterThanOrEqual(5);
		expect(eventKinds()).toContain("autoscale.slept");
		// Asleep: nothing more to do.
		hub.calls.length = 0;
		expect(await loop().tick()).toBe(0);
	});

	it("real requests keep a service awake; health probes do not", async () => {
		const id = await make({ sleep: { enabled: true, idleMinutes: 5 } }, 1, {
			health: { type: "http", path: "/up", port: 80 },
		});
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await request(id, { ts: at(-2 * MIN), path: "/checkout" });
		expect(await loop().tick()).toBe(0);
		await h.db.db.delete(requestLog);
		await request(id, { ts: at(-1 * MIN), path: "/up" });
		await request(id, { ts: at(-1 * MIN), path: "/healthz" });
		await request(id, { ts: at(-1 * MIN), path: "/readyz", method: "HEAD" });
		expect(await loop().tick()).toBe(1);
		expect(scales()).toEqual([0]);
	});

	it("a recent deploy restarts the idle clock", async () => {
		const id = await make({ sleep: { enabled: true, idleMinutes: 30 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await h.db.db
			.update(deployment)
			.set({ finishedAt: at(-3 * MIN) })
			.where(eq(deployment.serviceId, id));
		expect(await loop().tick()).toBe(0);
	});

	it("notices that the node woke a sleeping service and says so once", async () => {
		const id = await make({ sleep: { enabled: true, idleMinutes: 5 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await loop().tick();
		events.length = 0;
		// A status that arrives right after sleeping may still describe the awake service: ignored.
		clock = at(5_000);
		await onNodeStatus(rt(), nodeId, status(id, 1));
		expect((await state(id))?.state).toBe("asleep");
		clock = at(60_000);
		await onNodeStatus(rt(), nodeId, status(id, 1));
		await onNodeStatus(rt(), nodeId, status(id, 1));
		expect(await state(id)).toMatchObject({
			state: "awake",
			currentReplicas: 1,
			asleepSince: null,
		});
		expect(events.filter((e) => e.kind === "autoscale.woke")).toHaveLength(1);
		const wakes = (await decisions(id)).filter((d) => d.action === "wake");
		expect(wakes).toHaveLength(1);
		expect(wakes[0]).toMatchObject({ trigger: "waker", fromReplicas: 0, toReplicas: 1 });
	});

	it("a status from another node never wakes a service", async () => {
		const id = await make({ sleep: { enabled: true, idleMinutes: 5 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await loop().tick();
		const otherNode = await h.addNode(orgId, "other");
		clock = at(5 * MIN);
		await onNodeStatus(rt(), otherNode, status(id, 1));
		expect((await state(id))?.state).toBe("asleep");
	});

	it("a failed scale is recorded and not retried for a minute", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 140, 1);
		hub.handle("workload.scale", () => {
			throw new AppError("RUNTIME_ERROR", "no capacity left on the node");
		});
		await loop().tick();
		const row = await state(id);
		expect(row?.lastError).toContain("no capacity");
		expect(row?.currentReplicas).toBe(1);
		const [d] = await decisions(id);
		expect(d).toMatchObject({ action: "failed", toReplicas: 2 });
		hub.calls.length = 0;
		clock = at(30_000);
		await feed(id, 140, 1);
		expect(await loop().tick()).toBe(0);
		clock = at(61_000);
		await feed(id, 140, 1);
		expect(await loop().tick()).toBe(1);
	});

	it("only one instance decides per tick: the advisory lock", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 140, 1);
		const during = await h.db.db.transaction(async (tx) => {
			await tx.execute(sql`select pg_advisory_xact_lock(hashtext('wcws.autoscale'))`);
			return loop().tick();
		});
		expect(during).toBe(0);
		expect(scales()).toEqual([]);
		expect(await loop().tick()).toBe(1);
	});

	it("ignores services whose deployed spec does not scale, even if the saved spec does", async () => {
		const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
		await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
		await feed(id, 140, 1);
		// Edit the saved spec to turn scaling off without deploying: the node still runs what was deployed.
		await h.db.db.execute(sql`update service set spec = spec - 'scaling' where id = ${id}`);
		const view = await owner.caller.autoscale.get({ serviceId: id });
		expect(view).toMatchObject({ scalable: true, pendingDeploy: true });
		await h.db.db
			.insert(autoscaleState)
			.values({ serviceId: id, organizationId: orgId, currentReplicas: 1 });
		expect(await loop().tick()).toBe(1);
	});

	describe("history", () => {
		it("keeps the newest rows of a service and drops what is older than the window", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			for (let i = 0; i < HISTORY_ROWS_PER_SERVICE + 25; i++) {
				await recordDecision(
					h.db.db,
					{
						organizationId: orgId,
						serviceId: id,
						trigger: "auto",
						action: "scale_up",
						fromReplicas: 1,
						toReplicas: 2,
						reason: `row ${i}`,
						signals: null,
					},
					at(i * 1000),
				);
			}
			const rows = await decisions(id);
			expect(rows).toHaveLength(HISTORY_ROWS_PER_SERVICE);
			expect(rows[0]?.reason).toBe("row 25");
			expect(rows.at(-1)?.reason).toBe(`row ${HISTORY_ROWS_PER_SERVICE + 24}`);
			const far = new Date(clock.getTime() + 31 * 86_400_000);
			expect(await pruneDecisions(h.db.db, far)).toBeGreaterThan(0);
		});

		it("pages newest first through the API", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			for (let i = 0; i < 5; i++) {
				await recordDecision(
					h.db.db,
					{
						organizationId: orgId,
						serviceId: id,
						trigger: "auto",
						action: i % 2 ? "scale_down" : "scale_up",
						fromReplicas: 1,
						toReplicas: 2,
						reason: `n${i}`,
						signals: null,
					},
					at(i * 1000),
				);
			}
			const first = await owner.caller.autoscale.history({ serviceId: id, limit: 2 });
			expect(first.items.map((r) => r.reason)).toEqual(["n4", "n3"]);
			expect(first.nextCursor).not.toBeNull();
			const next = await owner.caller.autoscale.history({
				serviceId: id,
				limit: 10,
				cursor: first.nextCursor ?? undefined,
			});
			expect(next.items.map((r) => r.reason)).toEqual(["n2", "n1", "n0"]);
			expect(next.nextCursor).toBeNull();
		});

		it("builds the replica step series for the chart", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			const rec = (n: number, from: number, to: number, ms: number) =>
				recordDecision(
					h.db.db,
					{
						organizationId: orgId,
						serviceId: id,
						trigger: "auto",
						action: to > from ? "scale_up" : "scale_down",
						fromReplicas: from,
						toReplicas: to,
						reason: `step ${n}`,
						signals: null,
					},
					new Date(Date.now() - ms),
				);
			await rec(1, 1, 2, 50 * MIN);
			await rec(2, 2, 4, 20 * MIN);
			const { points } = await owner.caller.autoscale.replicaSeries({
				serviceId: id,
				from: new Date(Date.now() - 30 * MIN).toISOString(),
				to: new Date().toISOString(),
			});
			expect(points.map((p) => p.replicas)).toEqual([2, 4]);
		});
	});

	describe("manual overrides, permissions and isolation", () => {
		it("a manual scale is audited, recorded, announced and pauses the loop", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
			const res = await owner.caller.autoscale.scale({ serviceId: id, replicas: 4 });
			expect(res).toMatchObject({ replicas: 4, changed: true });
			expect(scales()).toEqual([4]);
			const [d] = await decisions(id);
			expect(d).toMatchObject({ trigger: "manual", action: "scale_up", toReplicas: 4 });
			expect(eventKinds()).toContain("autoscale.scaled");
			const audit = await owner.caller.audit.list({ limit: 20 });
			expect(audit.items.some((a) => a.action === "service.scale" && a.resourceId === id)).toBe(
				true,
			);
			// The loop stays out of the way: quiet CPU would scale down, but the hold is on.
			hub.calls.length = 0;
			await feed(id, 5, 4);
			expect(await loop().tick()).toBe(0);
			expect((await state(id))?.holdUntil).not.toBeNull();
		});

		it("rejects counts outside the bounds, and zero without sleep", async () => {
			const id = await make(
				{ mode: "auto", minReplicas: 2, maxReplicas: 4, target: { cpuPercent: 70 } },
				2,
			);
			expect(await codeOf(() => owner.caller.autoscale.scale({ serviceId: id, replicas: 9 }))).toBe(
				"BAD_REQUEST",
			);
			expect(await codeOf(() => owner.caller.autoscale.scale({ serviceId: id, replicas: 1 }))).toBe(
				"BAD_REQUEST",
			);
			expect(await codeOf(() => owner.caller.autoscale.scale({ serviceId: id, replicas: 0 }))).toBe(
				"BAD_REQUEST",
			);
			expect(scales()).toEqual([]);
		});

		it("refuses a manual change while a deployment runs, and for services that do not scale", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			const dep = newId("dep");
			const svc = (await h.db.db.select().from(service).where(eq(service.id, id)))[0];
			await h.db.db.insert(deployment).values({
				id: dep,
				organizationId: orgId,
				serviceId: id,
				revisionId: svc?.currentRevisionId ?? "",
				status: "deploying",
			});
			expect(await codeOf(() => owner.caller.autoscale.scale({ serviceId: id, replicas: 2 }))).toBe(
				"CONFLICT",
			);
			const plain = await owner.caller.service.create({
				environmentId: envId,
				name: `plain-${++counter}`,
				spec: sampleSpec(nodeId),
			});
			expect(
				await codeOf(() => owner.caller.autoscale.scale({ serviceId: plain.id, replicas: 2 })),
			).toBe("BAD_REQUEST");
		});

		it("the Wake now button wakes a sleeping service and refuses an awake one", async () => {
			const id = await make({ sleep: { enabled: true, idleMinutes: 5 } }, 2);
			await h.db.db.update(service).set({ desiredState: "running" }).where(eq(service.id, id));
			expect(await codeOf(() => owner.caller.autoscale.wake({ serviceId: id }))).toBe("CONFLICT");
			await loop().tick();
			hub.calls.length = 0;
			events.length = 0;
			const res = await owner.caller.autoscale.wake({ serviceId: id });
			expect(res.replicas).toBe(2);
			expect(scales()).toEqual([2]);
			expect(await state(id)).toMatchObject({ state: "awake", currentReplicas: 2 });
			expect(eventKinds()).toContain("autoscale.woke");
			const audit = await owner.caller.audit.list({ limit: 20 });
			expect(audit.items.some((a) => a.action === "service.wake" && a.resourceId === id)).toBe(
				true,
			);
		});

		it("viewers can read the state but cannot scale or wake", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			const viewer = await h.addUser(orgId, "viewer");
			const developer = await h.addUser(orgId, "developer");
			expect((await viewer.caller.autoscale.get({ serviceId: id })).scalable).toBe(true);
			expect((await viewer.caller.autoscale.history({ serviceId: id })).items).toBeDefined();
			expect(
				await codeOf(() => viewer.caller.autoscale.scale({ serviceId: id, replicas: 2 })),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.autoscale.wake({ serviceId: id }))).toBe("FORBIDDEN");
			expect(
				await codeOf(() => developer.caller.autoscale.scale({ serviceId: id, replicas: 2 })),
			).toBe("OK");
			expect(await codeOf(() => h.anon.autoscale.get({ serviceId: id }))).toBe("UNAUTHORIZED");
		});

		it("another organization sees and changes nothing", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			const otherOrg = await h.createOrg("Rivals");
			const rival = await h.addUser(otherOrg, "owner");
			expect(await codeOf(() => rival.caller.autoscale.get({ serviceId: id }))).toBe("NOT_FOUND");
			expect(await codeOf(() => rival.caller.autoscale.history({ serviceId: id }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => rival.caller.autoscale.replicaSeries({ serviceId: id }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => rival.caller.autoscale.scale({ serviceId: id, replicas: 2 }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => rival.caller.autoscale.wake({ serviceId: id }))).toBe("NOT_FOUND");
		});

		it("the loop writes state only for the organization that owns the service", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			const otherOrg = await h.createOrg("Intruders");
			const target = {
				serviceId: id,
				organizationId: otherOrg,
				nodeId,
				ref: { workloadId: id, orgSlug: "o", projectSlug: "p", environmentSlug: "e", name: "n" },
			};
			// A row exists for the real owner; a write that names another organization cannot touch it.
			await h.db.db
				.insert(autoscaleState)
				.values({ serviceId: id, organizationId: orgId, currentReplicas: 1 });
			await executeScale(rt(), target, 1, 3, {
				trigger: "auto",
				action: "scale_up",
				reason: "forged",
				signals: null,
			}).catch(() => undefined);
			expect((await state(id))?.currentReplicas).toBe(1);
		});
	});

	describe("deployments", () => {
		it("an autoscaled service deploys with the count the autoscaler reached", async () => {
			const id = await make(
				{ mode: "auto", minReplicas: 2, maxReplicas: 8, target: { cpuPercent: 70 } },
				2,
			);
			await h.db.db.insert(autoscaleState).values({
				serviceId: id,
				organizationId: orgId,
				state: "awake",
				currentReplicas: 5,
				specReplicas: 2,
			});
			const svc = (await h.db.db.select().from(service).where(eq(service.id, id)))[0];
			if (!svc) throw new Error("missing service");
			expect(await replicasForNextDeploy(h.db.db, id, svc.spec, 10)).toBe(5);
			// An edit of the initial count is a manual change.
			expect(await replicasForNextDeploy(h.db.db, id, { ...svc.spec, replicas: 3 }, 10)).toBe(3);
		});

		it("a finished deploy resets the cooldowns, wakes a sleeper and drops state for a spec without scaling", async () => {
			const id = await make({ sleep: { enabled: true, idleMinutes: 5 } }, 2);
			await h.db.db.insert(autoscaleState).values({
				serviceId: id,
				organizationId: orgId,
				state: "asleep",
				currentReplicas: 0,
				lastScaleDownAt: at(-MIN),
				asleepSince: at(-10 * MIN),
			});
			const svc = (await h.db.db.select().from(service).where(eq(service.id, id)))[0];
			if (!svc) throw new Error("missing service");
			await resetAfterDeploy(h.db.db, {
				serviceId: id,
				organizationId: orgId,
				spec: svc.spec,
				applied: 2,
				now: clock,
			});
			expect(await state(id)).toMatchObject({
				state: "awake",
				currentReplicas: 2,
				lastScaleDownAt: null,
				asleepSince: null,
			});
			expect(events.some((e) => e.kind === "autoscale.woke" && e.trigger === "deploy")).toBe(true);
			const { scaling: _scaling, ...bare } = svc.spec;
			await resetAfterDeploy(h.db.db, {
				serviceId: id,
				organizationId: orgId,
				spec: bare,
				applied: 2,
				now: clock,
			});
			expect(await state(id)).toBeUndefined();
		});
	});

	describe("events", () => {
		it("builds a message for each autoscale event, and rejects them for a missing service", async () => {
			const id = await make({ mode: "auto", maxReplicas: 6, target: { cpuPercent: 70 } });
			const base = { organizationId: orgId, serviceId: id, at: clock.toISOString() };
			const scaled = await buildEventContext(h.db.db, "https://wcws.test", {
				...base,
				kind: "autoscale.scaled",
				fromReplicas: 1,
				toReplicas: 3,
				trigger: "auto",
				detail: "CPU 140% of the limit",
			});
			expect(scaled?.message.title).toContain("Scaled up to 3");
			expect(scaled?.message.text).toContain("Replicas: 1 to 3");
			const slept = await buildEventContext(h.db.db, "https://wcws.test", {
				...base,
				kind: "autoscale.slept",
				trigger: "auto",
				detail: "No requests for 12 minutes",
			});
			expect(slept?.message.title).toContain("Asleep");
			const woke = await buildEventContext(h.db.db, "https://wcws.test", {
				...base,
				kind: "autoscale.woke",
				replicas: 1,
				trigger: "waker",
				detail: "A request arrived",
			});
			expect(woke?.message.text).toContain("awake with 1 replica(s)");
			const gone = await buildEventContext(h.db.db, "https://wcws.test", {
				...base,
				serviceId: "svc_missing",
				kind: "autoscale.woke",
				replicas: 1,
				trigger: "waker",
				detail: "x",
			});
			expect(gone).toBeNull();
		});

		it("a notification rule can subscribe to the autoscale events", async () => {
			const channel = await owner.caller.notification.channel.create({
				name: "Ops hook",
				settings: {
					kind: "slack",
					webhookUrl: "https://hooks.slack.com/services/T0001/B0001/SLACKSECRETXYZ12345",
				},
			});
			const rule = await owner.caller.notification.rule.create({
				name: "Scaling",
				channelId: channel.id,
				events: ["autoscale.scaled", "autoscale.slept", "autoscale.woke"],
			});
			expect(rule?.events).toEqual(["autoscale.scaled", "autoscale.slept", "autoscale.woke"]);
		});
	});
});
