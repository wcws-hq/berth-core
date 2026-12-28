import { auditLog, service, serviceLogClear } from "@wcws/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { appliedClear, logsSince } from "./log-clear";

const at = (iso: string) => new Date(iso);

describe("appliedClear", () => {
	const markers = [
		{ containerId: null, clearedAt: at("2026-11-16T10:00:00Z") },
		{ containerId: "c1", clearedAt: at("2026-11-16T11:00:00Z") },
		{ containerId: "c2", clearedAt: at("2026-11-16T09:00:00Z") },
	];

	it("takes the service's clear when no container is chosen", () => {
		expect(appliedClear(markers, undefined)).toEqual(at("2026-11-16T10:00:00Z"));
	});

	it("takes the later of the service's clear and the chosen container's own", () => {
		expect(appliedClear(markers, "c1")).toEqual(at("2026-11-16T11:00:00Z"));
		expect(appliedClear(markers, "c2")).toEqual(at("2026-11-16T10:00:00Z"));
	});

	it("ignores another container's clear, and is null when nothing was cleared", () => {
		expect(appliedClear([markers[1] as (typeof markers)[number]], "c2")).toBeNull();
		expect(appliedClear([], "c1")).toBeNull();
	});
});

describe("logsSince", () => {
	const NOW = Date.parse("2026-11-16T12:00:00Z");
	const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

	it("is the range alone, or nothing, without a clear", () => {
		expect(logsSince(undefined, null, NOW)).toBeUndefined();
		expect(logsSince("1h", null, NOW)).toBe(sec("2026-11-16T11:00:00Z"));
	});

	it("is the clear when there is no range", () => {
		expect(logsSince(undefined, at("2026-11-16T09:41:00Z"), NOW)).toBe(sec("2026-11-16T09:41:00Z"));
	});

	it("takes the later of range and clear, so a clear never reaches before the range and a range never reaches before a clear", () => {
		// Cleared 30 minutes ago, range 1 hour: the clear wins.
		expect(logsSince("1h", at("2026-11-16T11:30:00Z"), NOW)).toBe(sec("2026-11-16T11:30:00Z"));
		// Cleared 3 hours ago, range 5 minutes: the range wins.
		expect(logsSince("5m", at("2026-11-16T09:00:00Z"), NOW)).toBe(sec("2026-11-16T11:55:00Z"));
	});

	it("rounds the clear up to the next second so a line from the same second stays hidden", () => {
		expect(logsSince(undefined, at("2026-11-16T09:41:00.200Z"), NOW)).toBe(
			sec("2026-11-16T09:41:00Z") + 1,
		);
	});
});

describe("service.clearLogs and service.logsClearState", () => {
	let h: Harness;
	let orgId: string;
	let owner: Actor;
	let viewer: Actor;
	let editorWithoutLogs: Actor;
	let outsider: Actor;
	let serviceId: string;
	let nodeId: string;
	const hub = new FakeHub();

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Log clears");
		owner = await h.addUser(orgId, "owner", "owner-name");
		// Can read logs and the service, but cannot change it.
		viewer = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["service:read", "logs:read"]),
			"log-reader",
		);
		editorWithoutLogs = await h.addUser(
			orgId,
			await h.addCustomRole(orgId, ["service:read", "service:update"]),
			"editor",
		);
		outsider = await h.addUser(await h.createOrg("Elsewhere clears"), "owner", "outsider");
		nodeId = await h.addNode(orgId);
		hub.setOnline(nodeId);
		installHub(hub);
		const project = await owner.caller.project.create({ name: "Shop" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(nodeId),
			})
		).id;
	});
	afterAll(async () => {
		installHub(null);
		await h.close();
	});

	const rows = () =>
		h.db.db.select().from(serviceLogClear).where(eq(serviceLogClear.serviceId, serviceId));

	it("needs service:update and logs:read, and the service must be the caller's", async () => {
		expect(await codeOf(() => viewer.caller.service.clearLogs({ id: serviceId }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => editorWithoutLogs.caller.service.clearLogs({ id: serviceId }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => outsider.caller.service.clearLogs({ id: serviceId }))).toBe(
			"NOT_FOUND",
		);
		expect(await rows()).toHaveLength(0);
	});

	it("records a clear for the whole service, audits it with the service and container only, and returns the time", async () => {
		const out = await owner.caller.service.clearLogs({ id: serviceId });
		expect(Date.parse(out.clearedAt)).toBeGreaterThan(Date.now() - 60_000);
		const stored = await rows();
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({ containerId: null, organizationId: orgId });
		const audits = await h.db.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "service.logs_clear"), eq(auditLog.resourceId, serviceId)));
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({ actorId: owner.userId, resourceName: "web" });
		expect(audits[0]?.metadata).toEqual({ containerId: null });
	});

	it("moves the time forward on a second clear instead of adding a row", async () => {
		const before = (await rows())[0]?.clearedAt as Date;
		// The time is the database's own clock, so a real (short) delay is needed to see it move.
		await new Promise((r) => setTimeout(r, 20));
		await owner.caller.service.clearLogs({ id: serviceId });
		const after = await rows();
		expect(after).toHaveLength(1);
		expect(after[0]?.clearedAt.getTime() ?? 0).toBeGreaterThan(before.getTime());
	});

	it("keeps one row per container, upserted the same way", async () => {
		await owner.caller.service.clearLogs({ id: serviceId, containerId: "c1" });
		await owner.caller.service.clearLogs({ id: serviceId, containerId: "c1" });
		await owner.caller.service.clearLogs({ id: serviceId, containerId: "c2" });
		expect(await rows()).toHaveLength(3);
		const audits = await h.db.db
			.select()
			.from(auditLog)
			.where(eq(auditLog.action, "service.logs_clear"));
		expect(audits.some((a) => JSON.stringify(a.metadata) === '{"containerId":"c2"}')).toBe(true);
	});

	it("shows the markers, with who cleared, to anyone who can read logs, and hides them from other organizations", async () => {
		const state = await viewer.caller.service.logsClearState({ id: serviceId });
		expect(state.service?.clearedBy).toBeTruthy();
		expect(state.containers.map((c) => c.containerId).sort()).toEqual(["c1", "c2"]);
		expect(await codeOf(() => outsider.caller.service.logsClearState({ id: serviceId }))).toBe(
			"NOT_FOUND",
		);
		expect(
			await codeOf(() => editorWithoutLogs.caller.service.logsClearState({ id: serviceId })),
		).toBe("FORBIDDEN");
	});

	it("asks the node only for lines after the clear, the container's own clear for that container, and everything with includeCleared", async () => {
		const open = async (input: Record<string, unknown>) => {
			const before = hub.streams.length;
			const stream = await owner.caller.service.logs({ id: serviceId, ...input });
			const iterator = stream[Symbol.asyncIterator]();
			const read = iterator.next();
			await expect.poll(() => hub.streams.length).toBe(before + 1);
			const opened = hub.streams[before];
			const op = opened?.op;
			opened?.end("done");
			await read;
			await iterator.return?.();
			return op && "since" in op ? (op.since as number | undefined) : undefined;
		};
		const state = await owner.caller.service.logsClearState({ id: serviceId });
		const serviceClear = Math.ceil(Date.parse(state.service?.clearedAt as string) / 1000);
		const c1Clear = Math.ceil(
			Date.parse(state.containers.find((c) => c.containerId === "c1")?.clearedAt as string) / 1000,
		);
		expect(await open({})).toBe(serviceClear);
		expect(await open({ containerId: "c1" })).toBe(Math.max(serviceClear, c1Clear));
		expect(await open({ includeCleared: true })).toBeUndefined();
		// A short range later than the clear wins; the clear still wins over a long one.
		const short = await open({ range: "5m" });
		expect(short).toBeGreaterThanOrEqual(serviceClear);
		expect(await open({ range: "24h" })).toBe(serviceClear);
		expect(await open({ range: "24h", includeCleared: true })).toBeGreaterThan(
			Math.floor(Date.now() / 1000) - 24 * 3600 - 5,
		);
	});

	it("goes with the service when it is deleted", async () => {
		const project = await owner.caller.project.create({ name: "Temp" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const temp = await owner.caller.service.create({
			environmentId: env.id,
			name: "temp",
			spec: sampleSpec(nodeId),
		});
		await owner.caller.service.clearLogs({ id: temp.id });
		await h.db.db.delete(service).where(eq(service.id, temp.id));
		expect(
			await h.db.db.select().from(serviceLogClear).where(eq(serviceLogClear.serviceId, temp.id)),
		).toHaveLength(0);
	});
});
