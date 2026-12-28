import { auditLog, node, uptimeCheck, uptimeHourly, uptimeIncident, uptimeResult } from "@wcws/db";
import { type ProbeResult, unpackDays } from "@wcws/shared";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { type OutboundFetch, setOutboundFetch } from "../../safe-fetch";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { buildEventContext } from "../notification/messages";
import type { ProbeTransport } from "./probe";
import { recordRun, runCheck, type UptimeRuntime } from "./runner";
import { UptimeScheduler } from "./scheduler";

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("uptime checks", () => {
	let h: Harness;
	let hub: FakeHub;
	let owner: Actor;
	let orgId: string;
	let nodeId: string;
	let events: PlatformEvent[];
	let off: () => void;
	let clock: number;
	let answer: (url: string) => { status: number; body?: string } | Error;
	let probed: string[];
	let counter = 0;

	const transport: ProbeTransport = {
		fetch: async (req) => {
			probed.push(req.url.toString());
			const a = answer(req.url.toString());
			if (a instanceof Error) throw a;
			return { status: a.status, headers: {}, body: a.body ?? "" };
		},
		tcp: async () => undefined,
		tls: async () => ({
			expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
			authorized: true,
		}),
	};
	const runtime = (): UptimeRuntime => ({
		db: h.deps.db,
		hub: () => hub,
		now: () => new Date(clock),
		random: () => 0.5,
		transport,
	});
	const name = () => `check-${++counter}`;
	const url = () => `https://site-${counter}.example.com/health`;
	const create = (over: Record<string, unknown> = {}) =>
		owner.caller.uptime.check.create({
			name: name(),
			config: { type: "http", url: url() },
			...over,
		});
	const row = async (id: string) =>
		(await h.deps.db.select().from(uptimeCheck).where(eq(uptimeCheck.id, id)))[0];
	const ok = (latencyMs = 40, extra: Partial<ProbeResult> = {}): ProbeResult => ({
		ok: true,
		statusCode: 200,
		latencyMs,
		...extra,
	});
	const bad = (error = "Unexpected status 503."): ProbeResult => ({
		ok: false,
		statusCode: 503,
		latencyMs: 30,
		error,
	});
	const incidents = (checkId: string) =>
		h.deps.db.select().from(uptimeIncident).where(eq(uptimeIncident.checkId, checkId));
	const kinds = () => events.map((e) => e.kind);

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Probes");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		await h.deps.db
			.update(node)
			.set({ capabilities: ["deploy", "probe"] })
			.where(eq(node.id, nodeId));
		hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
	});
	afterAll(async () => {
		installHub(null);
		await h.close();
	});
	beforeEach(() => {
		events = [];
		off = onPlatformEvent((e) => {
			events.push(e);
		});
		clock = Date.now();
		answer = () => ({ status: 200, body: "ok" });
		probed = [];
		hub.calls.length = 0;
		hub.setOnline(nodeId);
	});
	afterEach(() => {
		off();
		setOutboundFetch(null);
	});

	describe("definition", () => {
		it("creates a check with the defaults and lists it", async () => {
			const c = await create();
			expect(c).toMatchObject({
				type: "http",
				vantage: "control-plane",
				intervalSec: 60,
				timeoutSec: 10,
				retries: 2,
				enabled: true,
				state: "unknown",
				displayState: "unknown",
				config: {
					expectStatus: "200-399",
					method: "GET",
					followRedirects: false,
					verifyTls: true,
					keyword: null,
				},
			});
			const list = await owner.caller.uptime.check.list({});
			expect(list.items.map((i) => i.id)).toContain(c.id);
			expect(await owner.caller.uptime.check.get({ id: c.id })).toMatchObject({ id: c.id });
		});

		it("checks tcp and tls-expiry targets", async () => {
			const t = await owner.caller.uptime.check.create({
				name: name(),
				config: { type: "tcp", host: "db.example.com", port: 5432 },
			});
			const s = await owner.caller.uptime.check.create({
				name: name(),
				config: { type: "tls-expiry", host: "example.com" },
			});
			expect(t.type).toBe("tcp");
			expect(s).toMatchObject({ type: "tls-expiry", config: { port: 443 } });
		});

		it("refuses what the control plane could never probe, before storing it", async () => {
			for (const target of [
				"https://10.0.0.5/",
				"http://127.0.0.1:8080/",
				"http://localhost/",
				"http://169.254.169.254/latest/meta-data/",
				"https://printer.local/",
			]) {
				expect(await codeOf(() => create({ config: { type: "http", url: target } })), target).toBe(
					"BAD_REQUEST",
				);
			}
			expect(
				await codeOf(() =>
					owner.caller.uptime.check.create({
						name: name(),
						config: { type: "tcp", host: "10.1.2.3", port: 22 },
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("allows private targets from a node, but never cloud metadata", async () => {
			const lan = await create({
				vantage: "node",
				nodeId,
				config: { type: "http", url: "http://192.168.1.20:8080/health" },
			});
			expect(lan).toMatchObject({ vantage: "node", nodeId });
			expect(
				await codeOf(() =>
					create({
						vantage: "node",
						nodeId,
						config: { type: "http", url: "http://169.254.169.254/" },
					}),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.uptime.check.create({
						name: name(),
						vantage: "node",
						nodeId,
						config: { type: "tcp", host: "100.100.100.200", port: 80 },
					}),
				),
			).toBe("BAD_REQUEST");
		});

		it("validates intervals, timeouts, retries and combinations", async () => {
			expect(await codeOf(() => create({ intervalSec: 29 }))).toBe("BAD_REQUEST");
			expect(await codeOf(() => create({ intervalSec: 3601 }))).toBe("BAD_REQUEST");
			expect(await codeOf(() => create({ intervalSec: 30, timeoutSec: 31 }))).toBe("BAD_REQUEST");
			expect(await codeOf(() => create({ intervalSec: 30, timeoutSec: 30 }))).toBe("OK");
			expect(await codeOf(() => create({ retries: 6 }))).toBe("BAD_REQUEST");
			expect(await codeOf(() => create({ tlsWarnDays: 3, tlsCriticalDays: 3 }))).toBe(
				"BAD_REQUEST",
			);
			expect(
				await codeOf(() =>
					create({ config: { type: "http", url: url(), method: "HEAD", keyword: "x" } }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => create({ config: { type: "http", url: url(), expectStatus: "abc" } })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => create({ config: { type: "http", url: "ftp://x.example.com/" } })),
			).toBe("BAD_REQUEST");
			expect(await codeOf(() => create({ vantage: "node" }))).toBe("BAD_REQUEST");
		});

		it("keeps names unique per organization", async () => {
			const first = await create();
			expect(await codeOf(() => create({ name: first.name }))).toBe("CONFLICT");
		});

		it("updates a field without touching the others, and restarts the state when the target moves", async () => {
			const c = await create({ retries: 1, latencyThresholdMs: 500 });
			await recordRun(runtime(), c.id, bad());
			await recordRun(runtime(), c.id, bad());
			expect((await row(c.id))?.state).toBe("down");
			const renamed = await owner.caller.uptime.check.update({ id: c.id, name: `${c.name}-x` });
			expect(renamed).toMatchObject({ retries: 1, latencyThresholdMs: 500, state: "down" });
			expect((await incidents(c.id))[0]?.resolvedAt).toBeNull();
			const moved = await owner.caller.uptime.check.update({
				id: c.id,
				config: { type: "http", url: "https://moved.example.com/" },
			});
			expect(moved.state).toBe("unknown");
			const closed = (await incidents(c.id))[0];
			expect(closed?.resolvedAt).not.toBeNull();
			expect(closed?.updates.at(-1)?.message).toBe("The check was reconfigured.");
			// reconfiguring is not recovery: nobody is told the check is up
			expect(kinds().filter((k) => k === "uptime.up")).toEqual([]);
		});

		it("deletes a check with its history", async () => {
			const c = await create();
			await recordRun(runtime(), c.id, ok());
			await owner.caller.uptime.check.delete({ id: c.id });
			expect(await codeOf(() => owner.caller.uptime.check.get({ id: c.id }))).toBe("NOT_FOUND");
			const [left] = await h.deps.db
				.select({ n: count() })
				.from(uptimeResult)
				.where(eq(uptimeResult.checkId, c.id));
			expect(left?.n).toBe(0);
		});

		it("audits every change, without the path or keyword of the target", async () => {
			const c = await create({
				config: {
					type: "http",
					url: "https://audited.example.com/secret/path?token=abc",
					keyword: "hunter2",
				},
			});
			await owner.caller.uptime.check.update({ id: c.id, intervalSec: 120 });
			await owner.caller.uptime.check.delete({ id: c.id });
			const rows = await h.deps.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.organizationId, orgId), eq(auditLog.resourceId, c.id)));
			expect(rows.map((r) => r.action).sort()).toEqual([
				"uptime.check_create",
				"uptime.check_delete",
				"uptime.check_update",
			]);
			const text = JSON.stringify(rows.map((r) => r.metadata));
			expect(text).toContain("audited.example.com");
			expect(text).not.toMatch(/secret\/path|token=abc|hunter2/);
		});

		it("caps the checks of an organization", async () => {
			const other = await h.createOrg("Crowded");
			const crowd = await h.addUser(other, "owner", "crowd");
			const filler = Array.from({ length: 200 }, (_, i) => ({
				id: `upc_fill${i}`,
				organizationId: other,
				name: `fill-${i}`,
				type: "tcp" as const,
				config: { type: "tcp" as const, host: "x.example.com", port: 1 },
			}));
			await h.deps.db.insert(uptimeCheck).values(filler);
			expect(
				await codeOf(() =>
					crowd.caller.uptime.check.create({
						name: "one-too-many",
						config: { type: "tcp", host: "y.example.com", port: 2 },
					}),
				),
			).toBe("UNPROCESSABLE_CONTENT");
		});
	});

	describe("state and incidents", () => {
		it("opens one incident when a check is confirmed down, and resolves it on recovery", async () => {
			const c = await create();
			const rt = runtime();
			await recordRun(rt, c.id, ok());
			expect((await row(c.id))?.state).toBe("up");
			clock += MIN;
			await recordRun(rt, c.id, bad("Timed out."));
			await recordRun(rt, c.id, bad("Timed out."));
			expect((await row(c.id))?.state).toBe("up");
			expect(await incidents(c.id)).toHaveLength(0);
			expect(kinds()).toEqual([]);
			// the third failure is the confirmation (retries = 2)
			await recordRun(rt, c.id, bad("Timed out."), new Date(clock + 20_000));
			expect((await row(c.id))?.state).toBe("down");
			const open = await incidents(c.id);
			expect(open).toHaveLength(1);
			expect(open[0]).toMatchObject({
				kind: "auto",
				status: "investigating",
				impact: "down",
				cause: "Timed out.",
			});
			expect(open[0]?.resolvedAt).toBeNull();
			expect(kinds()).toEqual(["uptime.down"]);

			// more failures: no second incident, no second event
			await recordRun(rt, c.id, bad(), new Date(clock + 60_000));
			await recordRun(rt, c.id, bad(), new Date(clock + 120_000));
			expect(await incidents(c.id)).toHaveLength(1);
			expect(kinds()).toEqual(["uptime.down"]);

			// one good answer is not recovery; two are
			await recordRun(rt, c.id, ok(), new Date(clock + 180_000));
			expect((await row(c.id))?.state).toBe("down");
			await recordRun(rt, c.id, ok(), new Date(clock + 240_000));
			expect((await row(c.id))?.state).toBe("up");
			const [resolved] = await incidents(c.id);
			expect(resolved?.status).toBe("resolved");
			expect(resolved?.resolvedAt).not.toBeNull();
			const up = events.find((e) => e.kind === "uptime.up");
			expect(up).toMatchObject({ kind: "uptime.up", checkId: c.id });
			expect(up && "downSec" in up ? up.downSec : -1).toBe(220);
			// duration is on the incident list
			const listed = await owner.caller.uptime.incident.list({ state: "resolved" });
			expect(listed.items.find((i) => i.kind === "auto")).toMatchObject({ durationSec: 220 });
		});

		it("looks again quickly while a failure or a recovery is being confirmed", async () => {
			const c = await create({ intervalSec: 300 });
			const rt = runtime();
			await recordRun(rt, c.id, ok());
			expect(((await row(c.id))?.nextRunAt.getTime() ?? 0) - clock).toBeGreaterThan(250_000);
			await recordRun(rt, c.id, bad());
			const next = (await row(c.id))?.nextRunAt.getTime() ?? 0;
			expect(next - clock).toBeLessThanOrEqual(11_000);
			expect(next - clock).toBeGreaterThanOrEqual(9_000);
		});

		it("marks a check degraded after three slow answers and announces it once", async () => {
			const c = await create({ latencyThresholdMs: 200 });
			const rt = runtime();
			await recordRun(rt, c.id, ok(50));
			await recordRun(rt, c.id, ok(900));
			await recordRun(rt, c.id, ok(900));
			expect((await row(c.id))?.state).toBe("up");
			await recordRun(rt, c.id, ok(900));
			expect((await row(c.id))?.state).toBe("degraded");
			expect(kinds()).toEqual(["uptime.degraded"]);
			await recordRun(rt, c.id, ok(900));
			expect(kinds()).toEqual(["uptime.degraded"]);
			// degraded is not an incident
			expect(await incidents(c.id)).toHaveLength(0);
			await recordRun(rt, c.id, ok(50));
			await recordRun(rt, c.id, ok(50));
			expect((await row(c.id))?.state).toBe("degraded");
			await recordRun(rt, c.id, ok(50));
			expect((await row(c.id))?.state).toBe("up");
			expect(kinds()).toEqual(["uptime.degraded"]);
		});

		it("announces a certificate once per level and again when it gets worse or is renewed", async () => {
			const c = await create({ tlsWarnDays: 14, tlsCriticalDays: 3 });
			const rt = runtime();
			const certEvents = () => events.filter((e) => e.kind === "uptime.cert_expiring");
			await recordRun(rt, c.id, ok(40, { tlsDaysLeft: 40 }));
			expect(certEvents()).toHaveLength(0);
			await recordRun(rt, c.id, ok(40, { tlsDaysLeft: 10 }));
			await recordRun(rt, c.id, ok(40, { tlsDaysLeft: 9 }));
			expect(certEvents()).toHaveLength(1);
			expect(certEvents()[0]).toMatchObject({ level: "warning", daysLeft: 10 });
			await recordRun(rt, c.id, ok(40, { tlsDaysLeft: 2 }));
			expect(certEvents().map((e) => ("level" in e ? e.level : ""))).toEqual([
				"warning",
				"critical",
			]);
			await recordRun(rt, c.id, ok(40, { tlsDaysLeft: 90 }));
			await recordRun(rt, c.id, ok(40, { tlsDaysLeft: 12 }));
			expect(certEvents()).toHaveLength(3);
		});

		it("does not alert, open incidents or announce inside a maintenance window, and shows maintenance", async () => {
			const c = await create({ retries: 0 });
			const rt = runtime();
			await recordRun(rt, c.id, ok());
			const starts = new Date(Date.now() - HOUR);
			const ends = new Date(Date.now() + HOUR);
			const window = await owner.caller.uptime.maintenance.create({
				title: "Database upgrade",
				checkIds: [c.id],
				startsAt: starts.toISOString(),
				endsAt: ends.toISOString(),
			});
			expect(window.phase).toBe("active");
			const during = new Date(Date.now() - 10 * MIN);
			await recordRun(rt, c.id, bad(), during);
			await recordRun(rt, c.id, bad(), new Date(during.getTime() + MIN));
			expect(await incidents(c.id)).toHaveLength(0);
			expect(kinds()).toEqual([]);
			const flagged = await h.deps.db
				.select()
				.from(uptimeResult)
				.where(and(eq(uptimeResult.checkId, c.id), eq(uptimeResult.maintenance, true)));
			expect(flagged).toHaveLength(2);
			const shown = await owner.caller.uptime.check.get({ id: c.id });
			expect(shown.displayState).toBe("maintenance");
			expect(shown.state).toBe("down");
			// the first answer after the window brings the incident back in line
			await recordRun(rt, c.id, bad(), new Date(ends.getTime() + MIN));
			expect(await incidents(c.id)).toHaveLength(1);
			expect(kinds()).toEqual(["uptime.down"]);
		});

		it("leaves maintenance answers out of the uptime numbers", async () => {
			const c = await create({ retries: 0 });
			const rt = runtime();
			const now = Date.now();
			for (let i = 0; i < 8; i++) await recordRun(rt, c.id, ok(), new Date(now - (i + 20) * MIN));
			for (let i = 0; i < 2; i++) await recordRun(rt, c.id, bad(), new Date(now - (i + 40) * MIN));
			await owner.caller.uptime.maintenance.create({
				title: "Planned",
				checkIds: [c.id],
				startsAt: new Date(now - 4 * HOUR).toISOString(),
				endsAt: new Date(now - 2 * HOUR).toISOString(),
			});
			for (let i = 0; i < 6; i++)
				await recordRun(rt, c.id, bad(), new Date(now - 3 * HOUR - i * MIN));
			const shown = await owner.caller.uptime.check.get({ id: c.id });
			// 8 good and 2 bad count; the 6 failures in the window do not
			expect(shown.uptime.d1).toBe(80);
			expect(shown.uptime.d7).toBe(80);
		});

		it("computes median and 95th percentile latency", async () => {
			const c = await create();
			const rt = runtime();
			const now = Date.now();
			for (let i = 1; i <= 10; i++) await recordRun(rt, c.id, ok(i * 100), new Date(now - i * MIN));
			const shown = await owner.caller.uptime.check.get({ id: c.id });
			expect(shown.latency.p50).toBeGreaterThanOrEqual(500);
			expect(shown.latency.p50).toBeLessThanOrEqual(600);
			expect(shown.latency.p95).toBeGreaterThanOrEqual(950);
			expect(shown.latency.p95).toBeLessThanOrEqual(1000);
			expect(shown.samples).toHaveLength(10);
			expect(shown.samples[0]?.latencyMs).toBe(1000);
		});

		it("rolls answers up by the hour so 30 and 90 day uptime outlives the raw rows", async () => {
			const c = await create({ retries: 0 });
			const rt = runtime();
			const now = Date.now();
			// 20 days ago: 100 answers, 10 failed. 60 days ago: 100 answers, none failed.
			await h.deps.db.insert(uptimeHourly).values([
				{
					checkId: c.id,
					hour: new Date(Math.floor((now - 20 * DAY) / HOUR) * HOUR),
					total: 100,
					failed: 10,
					slow: 0,
					maintenance: 0,
				},
				{
					checkId: c.id,
					hour: new Date(Math.floor((now - 60 * DAY) / HOUR) * HOUR),
					total: 100,
					failed: 0,
					slow: 0,
					maintenance: 0,
				},
			]);
			await recordRun(rt, c.id, ok(), new Date(now - 30 * MIN));
			const shown = await owner.caller.uptime.check.get({ id: c.id });
			expect(shown.uptime.d1).toBe(100);
			expect(shown.uptime.d7).toBe(100);
			// 101 answers, 10 failed
			expect(shown.uptime.d30).toBeCloseTo((91 / 101) * 100, 2);
			// 201 answers, 10 failed
			expect(shown.uptime.d90).toBeCloseTo((191 / 201) * 100, 2);
			const days = unpackDays(shown.bar);
			expect(days).toHaveLength(90);
			expect(days.filter((d) => d.state !== "unknown").length).toBeGreaterThanOrEqual(3);
		});

		it("aggregates raw answers into hourly rows and prunes past retention", async () => {
			const c = await create({ retries: 0 });
			const scheduler = new UptimeScheduler(runtime());
			const real = Date.now();
			clock = real;
			const twoDaysAgo = new Date(Math.floor((real - 2 * DAY) / HOUR) * HOUR + 5 * MIN);
			await h.deps.db.insert(uptimeResult).values([
				{ checkId: c.id, at: twoDaysAgo, ok: true, latencyMs: 100 },
				{ checkId: c.id, at: new Date(twoDaysAgo.getTime() + MIN), ok: true, latencyMs: 300 },
				{ checkId: c.id, at: new Date(twoDaysAgo.getTime() + 2 * MIN), ok: false, latencyMs: 30 },
				{
					checkId: c.id,
					at: new Date(twoDaysAgo.getTime() + 3 * MIN),
					ok: false,
					maintenance: true,
					latencyMs: 30,
				},
				{ checkId: c.id, at: new Date(real - 8 * DAY), ok: true, latencyMs: 10 },
			]);
			await h.deps.db.insert(uptimeHourly).values({
				checkId: c.id,
				hour: new Date(real - 401 * DAY),
				total: 5,
				failed: 0,
				slow: 0,
				maintenance: 0,
			});
			const pruned = await scheduler.maintain();
			expect(pruned).toMatchObject({ results: 1, hourly: 1 });
			const hourly = await h.deps.db
				.select()
				.from(uptimeHourly)
				.where(eq(uptimeHourly.checkId, c.id));
			expect(hourly).toHaveLength(1);
			expect(hourly[0]).toMatchObject({ total: 4, failed: 1, maintenance: 1 });
			expect(hourly[0]?.latencyP50Ms).toBe(200);
			// a second pass changes nothing
			await scheduler.maintain();
			expect(
				await h.deps.db.select().from(uptimeHourly).where(eq(uptimeHourly.checkId, c.id)),
			).toHaveLength(1);
			const [raw] = await h.deps.db
				.select({ n: count() })
				.from(uptimeResult)
				.where(eq(uptimeResult.checkId, c.id));
			expect(raw?.n).toBe(4);
		});

		it("keeps the unbounded tables bounded: results are indexed and retention removes old incidents", async () => {
			const idx = await h.deps.db.execute<{ indexname: string }>(
				sql`select indexname from pg_indexes where tablename in ('uptime_result','uptime_hourly','uptime_check','uptime_incident')`,
			);
			const names = idx.map((i) => i.indexname);
			expect(names).toEqual(
				expect.arrayContaining([
					"uptime_result_check_at_idx",
					"uptime_result_at_idx",
					"uptime_hourly_hour_idx",
					"uptime_check_due_idx",
					"uptime_incident_open_auto_uq",
				]),
			);
			const c = await create();
			const old = new Date(Date.now() - 401 * DAY);
			await h.deps.db.insert(uptimeIncident).values({
				id: "upi_old_one",
				organizationId: orgId,
				kind: "manual",
				status: "resolved",
				title: "ancient",
				checkIds: [c.id],
				startedAt: old,
				resolvedAt: old,
			});
			await new UptimeScheduler(runtime()).maintain();
			expect(
				await h.deps.db.select().from(uptimeIncident).where(eq(uptimeIncident.id, "upi_old_one")),
			).toHaveLength(0);
		});
	});

	describe("scheduler", () => {
		// Checks of earlier tests are due too; the scheduler tests count what they claim.
		beforeEach(async () => {
			await h.deps.db.delete(uptimeCheck);
		});

		it("runs a due check once, moves the persisted next run forward, and waits for the next due time", async () => {
			const c = await create({ intervalSec: 60 });
			clock = Date.now() + 1_000;
			const scheduler = new UptimeScheduler(runtime());
			expect(await scheduler.tick()).toBe(1);
			await scheduler.idle();
			expect(probed).toHaveLength(1);
			const after = await row(c.id);
			const delay = (after?.nextRunAt.getTime() ?? 0) - clock;
			expect(delay).toBeGreaterThanOrEqual(54_000);
			expect(delay).toBeLessThanOrEqual(66_000);
			expect(after?.state).toBe("up");
			clock += 30_000;
			expect(await scheduler.tick()).toBe(0);
			clock += 40_000;
			expect(await scheduler.tick()).toBe(1);
			await scheduler.idle();
			expect(probed).toHaveLength(2);
		});

		it("resumes from the stored time after a restart and never double-runs across instances", async () => {
			const c = await create({ intervalSec: 120 });
			clock = Date.now() + 1_000;
			const a = new UptimeScheduler(runtime());
			const b = new UptimeScheduler(runtime());
			const claimed = (await Promise.all([a.tick(), b.tick(), a.tick(), b.tick()])).reduce(
				(x, y) => x + y,
				0,
			);
			await Promise.all([a.idle(), b.idle()]);
			expect(claimed).toBe(1);
			expect(probed).toHaveLength(1);
			// a brand new instance (restart) sees the persisted next run and does nothing
			clock += 30_000;
			expect(await new UptimeScheduler(runtime()).tick()).toBe(0);
			expect((await row(c.id))?.lastCheckedAt).not.toBeNull();
		});

		it("skips disabled checks, and runs one again when it is switched back on", async () => {
			const c = await create({ enabled: false });
			const scheduler = new UptimeScheduler(runtime());
			expect(await scheduler.tick()).toBe(0);
			await owner.caller.uptime.check.update({ id: c.id, enabled: true });
			clock = Date.now() + 1_000;
			expect(await scheduler.tick()).toBe(1);
			await scheduler.idle();
		});

		it("bounds how many probes run at once", async () => {
			const fresh = await h.createOrg("Burst");
			const burst = await h.addUser(fresh, "owner", "burst");
			for (let i = 0; i < 12; i++) {
				await burst.caller.uptime.check.create({
					name: `b-${i}`,
					config: { type: "http", url: `https://burst-${i}.example.com/` },
				});
			}
			clock = Date.now() + 1_000;
			let running = 0;
			let peak = 0;
			const release: Array<() => void> = [];
			const slow: ProbeTransport = {
				...transport,
				fetch: async () => {
					running++;
					peak = Math.max(peak, running);
					await new Promise<void>((resolve) => release.push(resolve));
					running--;
					return { status: 200, headers: {}, body: "" };
				},
			};
			const scheduler = new UptimeScheduler({ ...runtime(), transport: slow }, { concurrency: 4 });
			expect(await scheduler.tick()).toBe(12);
			await vi.waitFor(() => expect(release.length).toBe(4));
			expect(running).toBe(4);
			for (let finished = 0; finished < 12; finished++) {
				await vi.waitFor(() => expect(release.length).toBeGreaterThan(0));
				release.shift()?.();
			}
			await scheduler.idle();
			expect(peak).toBe(4);
		});

		it("never lets one failing probe stop the others, and records an unreachable target as down", async () => {
			const c = await create({ retries: 0 });
			clock = Date.now() + 1_000;
			answer = () => new Error("boom");
			const scheduler = new UptimeScheduler(runtime());
			await scheduler.tick();
			await scheduler.idle();
			const after = await row(c.id);
			expect(after?.state).toBe("down");
			// the error text of the transport is reduced to a class of failure
			expect(after?.lastError).toBe("The target could not be reached.");
		});
	});

	describe("running from a node", () => {
		const node1 = async (over: Record<string, unknown> = {}) =>
			create({
				vantage: "node",
				nodeId,
				config: { type: "http", url: "http://10.0.0.9:3000/health" },
				...over,
			});
		const probeOps = () =>
			hub.callsOf("probe.run").flatMap((c) => (c.op.kind === "probe.run" ? [c.op] : []));

		it("sends probe.run to the node and records its answer", async () => {
			const c = await node1();
			hub.handle("probe.run", () => ({ ok: true, statusCode: 200, latencyMs: 12 }));
			await runCheck(runtime(), (await row(c.id)) as NonNullable<Awaited<ReturnType<typeof row>>>);
			const [op] = probeOps();
			expect(op).toMatchObject({ kind: "probe.run", timeoutSec: 10, target: { type: "http" } });
			const after = await row(c.id);
			expect(after).toMatchObject({ state: "up", lastLatencyMs: 12 });
		});

		it("lets the node reach private addresses only for a check bound to a service on that node, or with the organization setting", async () => {
			const loose = await node1();
			const project = await owner.caller.project.create({ name: `Probe ${counter}` });
			const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
			const svc = await owner.caller.service.create({
				environmentId: env.id,
				name: "api",
				spec: sampleSpec(nodeId),
			});
			const bound = await node1({ serviceId: svc.id });
			hub.handle("probe.run", () => ({ ok: true, latencyMs: 5 }));
			const rt = runtime();
			await runCheck(rt, (await row(loose.id)) as never);
			await runCheck(rt, (await row(bound.id)) as never);
			expect(probeOps().map((o) => o.allowPrivate)).toEqual([false, true]);
			await owner.caller.settings.update({ allowPrivateProbes: true });
			hub.calls.length = 0;
			await runCheck(rt, (await row(loose.id)) as never);
			expect(probeOps().map((o) => o.allowPrivate)).toEqual([true]);
			await owner.caller.settings.update({ allowPrivateProbes: false });
		});

		it("treats an unreachable node as no answer, not as an outage", async () => {
			const c = await node1({ retries: 0 });
			hub.setOnline(nodeId, false);
			await runCheck(runtime(), (await row(c.id)) as never);
			const after = await row(c.id);
			expect(after).toMatchObject({ state: "unknown", lastError: "The node is offline." });
			expect(await incidents(c.id)).toHaveLength(0);
			expect(kinds()).toEqual([]);
		});

		it("does not ask a node whose agent cannot probe", async () => {
			await h.deps.db
				.update(node)
				.set({ capabilities: ["deploy"] })
				.where(eq(node.id, nodeId));
			const c = await node1();
			await runCheck(runtime(), (await row(c.id)) as never);
			expect(probeOps()).toHaveLength(0);
			expect((await row(c.id))?.lastError).toContain("cannot run probes");
			await h.deps.db
				.update(node)
				.set({ capabilities: ["deploy", "probe"] })
				.where(eq(node.id, nodeId));
		});

		it("records a failure the node reports, with the node's short reason", async () => {
			const c = await node1({ retries: 0 });
			hub.handle("probe.run", () => ({ ok: false, latencyMs: 9, error: "Connection refused." }));
			await runCheck(runtime(), (await row(c.id)) as never);
			expect(await row(c.id)).toMatchObject({ state: "down", lastError: "Connection refused." });
			hub.handle("probe.run", () => ({ nonsense: true }));
			await runCheck(runtime(), (await row(c.id)) as never);
			expect((await row(c.id))?.lastError).toBe("The node returned an unreadable answer.");
		});
	});

	describe("test now", () => {
		it("runs a check without recording anything", async () => {
			const fake: OutboundFetch = async () => ({ status: 200, headers: {}, body: "fine" });
			setOutboundFetch(fake);
			const c = await create();
			const stored = await owner.caller.uptime.check.test({ id: c.id });
			expect(stored).toMatchObject({ available: true, result: { ok: true, statusCode: 200 } });
			const draft = await owner.caller.uptime.check.test({
				config: { type: "http", url: "https://draft.example.com/", keyword: "fine" },
			});
			expect(draft).toMatchObject({ available: true, result: { ok: true } });
			const [results] = await h.deps.db
				.select({ n: count() })
				.from(uptimeResult)
				.where(eq(uptimeResult.checkId, c.id));
			expect(results?.n).toBe(0);
			expect((await row(c.id))?.state).toBe("unknown");
			expect(kinds()).toEqual([]);
		});

		it("refuses a private target outright and reports an unreachable node", async () => {
			expect(
				await codeOf(() =>
					owner.caller.uptime.check.test({ config: { type: "http", url: "http://10.1.1.1/" } }),
				),
			).toBe("BAD_REQUEST");
			hub.setOnline(nodeId, false);
			const result = await owner.caller.uptime.check.test({
				vantage: "node",
				nodeId,
				config: { type: "http", url: "http://10.1.1.1/" },
			});
			expect(result).toEqual({ available: false, reason: "The node is offline." });
		});
	});

	describe("from a service", () => {
		let serviceId: string;
		let internalId: string;
		let bareId: string;

		beforeAll(async () => {
			const project = await owner.caller.project.create({ name: "Storefront" });
			const env = await owner.caller.environment.create({
				projectId: project.id,
				name: "Production",
			});
			const spec = (over: Record<string, unknown>) => sampleSpec(nodeId, over);
			serviceId = (
				await owner.caller.service.create({
					environmentId: env.id,
					name: "shop",
					spec: spec({
						domains: [
							{ host: "shop.example.com", port: 80, path: "/", https: true },
							{ host: "api.shop.example.com", port: 80, path: "/v1", https: true },
							{ host: "plain.shop.example.com", port: 80, path: "/", https: false },
						],
					}),
				})
			).id;
			internalId = (
				await owner.caller.service.create({
					environmentId: env.id,
					name: "worker",
					spec: spec({ exposure: "internal" }),
				})
			).id;
			bareId = (
				await owner.caller.service.create({ environmentId: env.id, name: "bare", spec: spec({}) })
			).id;
		});

		it("creates a check for each public domain and skips what already has one", async () => {
			const first = await owner.caller.uptime.check.addFromService({ serviceId });
			expect(first.skipped).toBe(0);
			expect(
				first.created.map((c) => (c.config.type === "http" ? c.config.url : "")).sort(),
			).toEqual([
				"http://plain.shop.example.com/",
				"https://api.shop.example.com/v1",
				"https://shop.example.com/",
			]);
			for (const c of first.created) {
				expect(c).toMatchObject({
					serviceId,
					vantage: "control-plane",
					config: { expectStatus: "200-399" },
				});
			}
			const again = await owner.caller.uptime.check.addFromService({ serviceId });
			expect(again.created).toHaveLength(0);
			expect(again.skipped).toBe(3);
			const listed = await owner.caller.uptime.check.list({ serviceId });
			expect(listed.items).toHaveLength(3);
		});

		it("can run the new checks from the service's node", async () => {
			const project = await owner.caller.project.create({ name: "Inner" });
			const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
			const svc = await owner.caller.service.create({
				environmentId: env.id,
				name: "inner",
				spec: sampleSpec(nodeId, {
					domains: [{ host: "inner.example.com", port: 80, path: "/", https: true }],
				}),
			});
			const made = await owner.caller.uptime.check.addFromService({
				serviceId: svc.id,
				vantage: "node",
			});
			expect(made.created[0]).toMatchObject({ vantage: "node", nodeId, serviceId: svc.id });
		});

		it("explains why there is nothing to add", async () => {
			expect(
				await codeOf(() => owner.caller.uptime.check.addFromService({ serviceId: internalId })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() => owner.caller.uptime.check.addFromService({ serviceId: bareId })),
			).toBe("BAD_REQUEST");
		});
	});

	describe("incidents and maintenance by hand", () => {
		it("writes an incident, posts updates and resolves it", async () => {
			const c = await create();
			const inc = await owner.caller.uptime.incident.create({
				title: "Slow checkout",
				message: "We are looking into it.",
				impact: "degraded",
				checkIds: [c.id],
			});
			expect(inc).toMatchObject({ kind: "manual", status: "investigating", resolvedAt: null });
			const posted = await owner.caller.uptime.incident.update({
				id: inc.id,
				status: "monitoring",
				message: "A fix is out.",
			});
			expect(posted.updates.map((u) => u.status)).toEqual(["investigating", "monitoring"]);
			const done = await owner.caller.uptime.incident.update({
				id: inc.id,
				status: "resolved",
				message: "All clear.",
			});
			expect(done.resolvedAt).not.toBeNull();
			const open = await owner.caller.uptime.incident.list({ state: "open" });
			expect(open.items.find((i) => i.id === inc.id)).toBeUndefined();
			await owner.caller.uptime.incident.delete({ id: inc.id });
		});

		it("will not edit or delete the incidents the state machine owns", async () => {
			const c = await create({ retries: 0 });
			await recordRun(runtime(), c.id, bad());
			const [auto] = await incidents(c.id);
			expect(auto).toBeDefined();
			expect(
				await codeOf(() => owner.caller.uptime.incident.update({ id: auto?.id ?? "", title: "x" })),
			).toBe("BAD_REQUEST");
			expect(await codeOf(() => owner.caller.uptime.incident.delete({ id: auto?.id ?? "" }))).toBe(
				"BAD_REQUEST",
			);
		});

		it("validates maintenance windows", async () => {
			const c = await create();
			const start = new Date(Date.now() + HOUR);
			const make = (startsAt: Date, endsAt: Date) =>
				owner.caller.uptime.maintenance.create({
					title: "Window",
					checkIds: [c.id],
					startsAt: startsAt.toISOString(),
					endsAt: endsAt.toISOString(),
				});
			expect(await codeOf(() => make(start, start))).toBe("BAD_REQUEST");
			expect(await codeOf(() => make(start, new Date(start.getTime() + 15 * DAY)))).toBe(
				"BAD_REQUEST",
			);
			const w = await make(start, new Date(start.getTime() + HOUR));
			expect(w.phase).toBe("upcoming");
			const shifted = await owner.caller.uptime.maintenance.update({
				id: w.id,
				endsAt: new Date(start.getTime() + 2 * HOUR).toISOString(),
			});
			expect(shifted.endsAt).toBe(new Date(start.getTime() + 2 * HOUR).toISOString());
			expect(
				(await owner.caller.uptime.maintenance.list({ when: "upcoming" })).items.map((i) => i.id),
			).toContain(w.id);
			await owner.caller.uptime.maintenance.delete({ id: w.id });
		});

		it("audits incident and maintenance changes", async () => {
			const c = await create();
			const inc = await owner.caller.uptime.incident.create({
				title: "Audit me",
				impact: "down",
				checkIds: [c.id],
			});
			await owner.caller.uptime.incident.delete({ id: inc.id });
			const rows = await h.deps.db
				.select({ action: auditLog.action })
				.from(auditLog)
				.where(
					and(
						eq(auditLog.organizationId, orgId),
						inArray(auditLog.action, ["uptime.incident_create", "uptime.incident_delete"]),
					),
				);
			expect(rows.length).toBeGreaterThanOrEqual(2);
		});
	});

	describe("notifications", () => {
		it("turns the events into plain messages with the check, the target and a debounce window", async () => {
			const c = await create({ name: "Checkout" });
			const at = new Date().toISOString();
			const down = await buildEventContext(h.deps.db, "https://wcws.example.com", {
				kind: "uptime.down",
				organizationId: orgId,
				at,
				checkId: c.id,
				serviceId: null,
				detail: "Timed out. Authorization: Bearer abcdefghijklmnop123456",
			});
			expect(down?.message.title).toBe("Down: Checkout");
			expect(down?.message.text).toContain("Check: Checkout");
			expect(down?.dedupeWindowMs).toBeGreaterThan(0);
			expect(down?.dedupeKey).toBe(`uptime.down:${c.id}`);
			expect(down?.message.text).not.toContain("abcdefghijklmnop123456");
			const up = await buildEventContext(h.deps.db, "https://wcws.example.com", {
				kind: "uptime.up",
				organizationId: orgId,
				at,
				checkId: c.id,
				serviceId: null,
				downSec: 150,
			});
			expect(up?.message.title).toBe("Back up: Checkout");
			expect(up?.message.text).toContain("Down for: 3 min");
			const cert = await buildEventContext(h.deps.db, "https://wcws.example.com", {
				kind: "uptime.cert_expiring",
				organizationId: orgId,
				at,
				checkId: c.id,
				serviceId: null,
				daysLeft: 5,
				level: "warning",
			});
			expect(cert?.message.title).toBe("Certificate expires in 5 days: Checkout");
			expect(cert?.dedupeKey).toBe(`uptime.cert_expiring:${c.id}:warning`);
			const gone = await buildEventContext(h.deps.db, "https://wcws.example.com", {
				kind: "uptime.degraded",
				organizationId: orgId,
				at,
				checkId: "upc_missing",
				serviceId: null,
				detail: null,
			});
			expect(gone).toBeNull();
		});
	});

	describe("access", () => {
		let viewer: Actor;
		let developer: Actor;
		let admin: Actor;
		let stranger: Actor;
		let mine: string;

		beforeAll(async () => {
			viewer = await h.addUser(orgId, "viewer");
			developer = await h.addUser(orgId, "developer");
			admin = await h.addUser(orgId, "admin");
			stranger = await h.addUser(await h.createOrg("Elsewhere"), "owner", "stranger");
			mine = (
				await owner.caller.uptime.check.create({
					name: `iso-${Date.now()}`,
					config: { type: "http", url: "https://iso.example.com/" },
				})
			).id;
		});

		it("viewers read, developers manage checks, nobody below admin publishes a page", async () => {
			expect(await codeOf(() => viewer.caller.uptime.check.list({}))).toBe("OK");
			expect(await codeOf(() => viewer.caller.uptime.summary())).toBe("OK");
			expect(
				await codeOf(() =>
					viewer.caller.uptime.check.create({
						name: "v",
						config: { type: "tcp", host: "a.example.com", port: 1 },
					}),
				),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.uptime.check.test({ id: mine }))).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.uptime.check.delete({ id: mine }))).toBe("FORBIDDEN");
			expect(
				await codeOf(() =>
					developer.caller.uptime.check.create({
						name: `dev-${Date.now()}`,
						config: { type: "tcp", host: "a.example.com", port: 1 },
					}),
				),
			).toBe("OK");
			expect(
				await codeOf(() =>
					developer.caller.uptime.statusPage.create({ slug: "dev-page", title: "Dev" }),
				),
			).toBe("FORBIDDEN");
			expect(await codeOf(() => viewer.caller.uptime.statusPage.list({}))).toBe("OK");
			const page = await admin.caller.uptime.statusPage.create({
				slug: `perm-${Date.now()}`,
				title: "Perm",
				groups: [{ name: "Core", components: [{ checkId: mine, name: "Site" }] }],
			});
			expect(
				await codeOf(() =>
					developer.caller.uptime.statusPage.setPublished({ id: page.id, published: true }),
				),
			).toBe("FORBIDDEN");
			expect(
				await codeOf(() =>
					admin.caller.uptime.statusPage.setPublished({ id: page.id, published: true }),
				),
			).toBe("OK");
		});

		it("keeps organizations apart", async () => {
			expect(await codeOf(() => stranger.caller.uptime.check.get({ id: mine }))).toBe("NOT_FOUND");
			expect(
				await codeOf(() => stranger.caller.uptime.check.update({ id: mine, name: "mine now" })),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => stranger.caller.uptime.check.delete({ id: mine }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => stranger.caller.uptime.check.test({ id: mine }))).toBe("NOT_FOUND");
			expect(await codeOf(() => stranger.caller.uptime.check.results({ id: mine }))).toBe(
				"NOT_FOUND",
			);
			expect((await stranger.caller.uptime.check.list({})).items.map((i) => i.id)).not.toContain(
				mine,
			);
			expect(
				await codeOf(() =>
					stranger.caller.uptime.incident.create({ title: "x", impact: "down", checkIds: [mine] }),
				),
			).toBe("NOT_FOUND");
			const start = new Date(Date.now() + HOUR);
			expect(
				await codeOf(() =>
					stranger.caller.uptime.maintenance.create({
						title: "x",
						checkIds: [mine],
						startsAt: start.toISOString(),
						endsAt: new Date(start.getTime() + HOUR).toISOString(),
					}),
				),
			).toBe("NOT_FOUND");
			expect(
				await codeOf(() =>
					stranger.caller.uptime.statusPage.create({
						slug: `steal-${Date.now()}`,
						title: "x",
						groups: [{ name: "g", components: [{ checkId: mine, name: "Theirs" }] }],
					}),
				),
			).toBe("NOT_FOUND");
			const pages = await owner.caller.uptime.statusPage.list({});
			const mineId = pages.items[0]?.id ?? "";
			expect(await codeOf(() => stranger.caller.uptime.statusPage.get({ id: mineId }))).toBe(
				"NOT_FOUND",
			);
			expect(
				await codeOf(() =>
					stranger.caller.uptime.statusPage.setPublished({ id: mineId, published: false }),
				),
			).toBe("NOT_FOUND");
			expect(await codeOf(() => stranger.caller.uptime.statusPage.delete({ id: mineId }))).toBe(
				"NOT_FOUND",
			);
			// the owner's check is untouched
			expect((await row(mine))?.name).toMatch(/^iso-/);
		});

		it("counts checks and incidents per organization", async () => {
			const s = await stranger.caller.uptime.summary();
			expect(s).toMatchObject({ total: 0, openIncidents: 0 });
			const o = await owner.caller.uptime.summary();
			expect(o.total).toBeGreaterThan(5);
		});
	});
});
