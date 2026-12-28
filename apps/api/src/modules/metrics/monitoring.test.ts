import { metricSample, node, notificationChannel, notificationRule, toEnvelope } from "@wcws/db";
import { newId, type WorkloadStatus } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { MetricsIngestor } from "./ingest";
import { aggregateSeries } from "./monitoring";
import type { Series } from "./service";

const MIB = 1024 * 1024;

const series = (over: Partial<Series> = {}): Series => ({
	from: "2026-11-15T10:00:00.000Z",
	to: "2026-11-15T10:01:00.000Z",
	stepSec: 20,
	t: [0, 20_000, 40_000],
	cpuPercent: [10, null, 30],
	memoryBytes: [100, null, 300],
	memoryLimitBytes: [1000, 1000, 1000],
	diskBytes: [5, 5, null],
	netRxBytesPerSec: [10, null, null],
	netTxBytesPerSec: [1, 1, null],
	...over,
});

describe("aggregateSeries", () => {
	it("averages CPU, sums memory, disk and network rates, and leaves empty buckets empty", () => {
		const merged = aggregateSeries([
			series(),
			series({
				cpuPercent: [30, null, null],
				memoryBytes: [50, null, 50],
				netRxBytesPerSec: [5, null, 7],
				netTxBytesPerSec: [null, null, null],
			}),
		]);
		expect(merged.cpuPercent).toEqual([20, null, 30]);
		expect(merged.memoryBytes).toEqual([150, null, 350]);
		expect(merged.memoryLimitBytes).toEqual([2000, 2000, 2000]);
		expect(merged.diskBytes).toEqual([10, 10, null]);
		expect(merged.netRxBytesPerSec).toEqual([15, null, 7]);
		expect(merged.netTxBytesPerSec).toEqual([1, 1, null]);
		expect(merged.t).toEqual([0, 20_000, 40_000]);
	});
});

describe("monitoring procedures", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let outsider: Actor;
	let orgId: string;
	let node1: string;
	let node2: string;
	let foreignNode: string;
	let otherOrg: string;
	let webId: string;
	let apiId: string;
	let fake: FakeHub;
	const t0 = Date.now() - 30_000;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Monitor");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		otherOrg = await h.createOrg("Neighbour");
		outsider = await h.addUser(otherOrg, "owner");
		node1 = await h.addNode(orgId, "one");
		node2 = await h.addNode(orgId, "two");
		foreignNode = await h.addNode(otherOrg, "theirs");
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		webId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(node1),
			})
		).id;
		apiId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "api",
				spec: sampleSpec(node2),
			})
		).id;
		fake = new FakeHub();
		installHub(fake);
	});
	afterAll(async () => {
		installHub(null);
		await h.close();
	});

	it("stores the node's network counters from a heartbeat and omits them for an older agent", async () => {
		const ingestor = new MetricsIngestor(h.deps.db);
		const node = { cpuPercent: 10, memoryUsedMiB: 100, memoryTotalMiB: 1000 };
		const beat = (n: Record<string, number>) => ({
			type: "heartbeat" as const,
			ts: 1,
			node: { ...node, ...n },
			workloads: [],
			statuses: [],
		});
		ingestor.record(
			{ id: node1, organizationId: orgId },
			beat({ netRxBytes: 1000, netTxBytes: 400 }),
			new Date(t0),
		);
		ingestor.record(
			{ id: node1, organizationId: orgId },
			beat({ netRxBytes: 7000, netTxBytes: 1400 }),
			new Date(t0 + 10_000),
		);
		ingestor.record(
			{ id: node2, organizationId: orgId },
			beat({ netRxBytes: 100, netTxBytes: 100 }),
			new Date(t0),
		);
		ingestor.record(
			{ id: node2, organizationId: orgId },
			beat({ netRxBytes: 1100, netTxBytes: 300 }),
			new Date(t0 + 10_000),
		);
		ingestor.record(
			{ id: foreignNode, organizationId: otherOrg },
			beat({ netRxBytes: 5, netTxBytes: 5 }),
			new Date(t0),
		);
		// An agent from before the field existed sends no counters.
		ingestor.record({ id: node1, organizationId: orgId }, beat({}), new Date(t0 + 20_000));
		await ingestor.flush();
		const rows = await h.db.db.select().from(metricSample);
		expect(rows.find((r) => r.nodeId === node1 && r.netRxBytes === 7000)?.netTxBytes).toBe(1400);
		expect(rows.some((r) => r.nodeId === node1 && r.netRxBytes === null)).toBe(true);
	});

	it("returns node network rates and one aggregate series for every node of the organization", async () => {
		const range = {
			from: new Date(t0 - 10_000).toISOString(),
			to: new Date(t0 + 40_000).toISOString(),
			stepSec: 10,
		};
		const one = await owner.caller.metrics.node.series({ nodeId: node1, ...range });
		expect(one.netRxBytesPerSec.filter((v) => v !== null)).toEqual([600]);
		expect(one.netTxBytesPerSec.filter((v) => v !== null)).toEqual([100]);
		const all = await owner.caller.metrics.node.series(range);
		expect(all.t).toEqual(one.t);
		// 600 B/s on node one plus 100 B/s on node two; the other organization's node is not counted.
		expect(all.netRxBytesPerSec.filter((v) => v !== null)).toEqual([700]);
		expect(all.memoryBytes.find((v) => v !== null)).toBe(200 * MIB);
		expect(all.cpuPercent.find((v) => v !== null)).toBe(10);
		const theirs = await outsider.caller.metrics.node.series(range);
		expect(theirs.netRxBytesPerSec.filter((v) => v !== null)).toEqual([]);
		expect(theirs.memoryBytes.find((v) => v !== null)).toBe(100 * MIB);
		expect(await codeOf(() => outsider.caller.metrics.node.series({ nodeId: node1 }))).toBe(
			"NOT_FOUND",
		);
		const empty = await developer.caller.metrics.node.series({ ...range });
		expect(empty.t.length).toBe(all.t.length);
	});

	it("lists the live containers with network rates, phase and restarts, scoped to the organization", async () => {
		const now = Date.now();
		const sample = (serviceId: string, nodeId: string, ageMs: number, cpu: number, rx: number) => ({
			organizationId: orgId,
			nodeId,
			serviceId,
			ts: new Date(now - ageMs),
			cpuPercent: cpu,
			memoryBytes: 64 * MIB,
			netRxBytes: rx,
			netTxBytes: rx / 2,
		});
		await h.db.db.insert(metricSample).values([
			sample(webId, node1, 20_000, 40, 1000),
			sample(webId, node1, 10_000, 55, 3000),
			sample(apiId, node2, 10_000, 5, 500),
			// A sample from long ago is not live.
			{ ...sample(apiId, node2, 10 * 60_000, 90, 0) },
		]);
		const status: WorkloadStatus = {
			workloadId: webId,
			phase: "running",
			readyReplicas: 1,
			desiredReplicas: 1,
			restarts: 3,
			updatedAt: new Date().toISOString(),
		};
		fake.emitStatus(node1, status);
		const live = await owner.caller.metrics.node.containers({});
		expect(live.items.map((i) => i.name)).toEqual(["web", "api"]);
		const [web, api] = live.items;
		expect(web).toMatchObject({
			serviceId: webId,
			projectName: "Storefront",
			environmentName: "Production",
			nodeId: node1,
			phase: "running",
			restarts: 3,
			cpuPercent: 55,
			memoryBytes: 64 * MIB,
		});
		expect(web?.netRxBytesPerSec).toBeCloseTo(200);
		expect(web?.netTxBytesPerSec).toBeCloseTo(100);
		// Never reported by the node: unknown, not zero.
		expect(api).toMatchObject({
			phase: null,
			restarts: null,
			cpuPercent: 5,
			netRxBytesPerSec: null,
		});
		const filtered = await owner.caller.metrics.node.containers({ nodeId: node2 });
		expect(filtered.items.map((i) => i.name)).toEqual(["api"]);
		expect((await outsider.caller.metrics.node.containers({})).items).toEqual([]);
		expect(await codeOf(() => outsider.caller.metrics.node.containers({ nodeId: node1 }))).toBe(
			"NOT_FOUND",
		);
	});

	it("returns the thresholds of enabled node resource rules for the chart markers", async () => {
		const channelId = newId("nch");
		await h.db.db.insert(notificationChannel).values({
			id: channelId,
			organizationId: orgId,
			name: "ops-slack",
			kind: "slack",
			secret: toEnvelope(h.deps.keyring.encrypt("{}", `notification_channel.secret:${channelId}`)),
		});
		const rule = (name: string, over: Partial<typeof notificationRule.$inferInsert>) =>
			h.db.db.insert(notificationRule).values({
				id: newId("nrl"),
				organizationId: orgId,
				channelId,
				name,
				events: ["node.resource_threshold"],
				thresholds: { cpuPercent: 85, memoryPercent: null, diskPercent: 90, minutes: 5 },
				...over,
			});
		await rule("busy cpu", {});
		await rule("disabled", { enabled: false });
		await rule("other event", { events: ["deployment.failed"] });
		await rule("no limits", { thresholds: null });
		expect(await owner.caller.metrics.node.thresholds()).toEqual([
			expect.objectContaining({
				name: "busy cpu",
				cpuPercent: 85,
				memoryPercent: null,
				diskPercent: 90,
				minutes: 5,
			}),
		]);
		expect(await outsider.caller.metrics.node.thresholds()).toEqual([]);
	});

	it("compares the memory promised to each server's services with the memory the server has", async () => {
		const memoryOf = async (id: string, memoryMiB: number) =>
			h.db.db.update(node).set({ info: { memoryMiB } }).where(eq(node.id, id));
		await memoryOf(node1, 2048);
		const roomy = (await owner.caller.metrics.node.capacity()).items.find(
			(i) => i.nodeId === node1,
		);
		expect(roomy).toMatchObject({
			totalMiB: 2048,
			committedMiB: 512,
			serviceCount: 1,
			level: "ok",
		});

		const envId = (await owner.caller.service.get({ id: webId })).environmentId;
		await owner.caller.service.create({
			environmentId: envId,
			name: "heavy",
			spec: sampleSpec(node1, { resources: { cpuMillis: 500, memoryMiB: 800 } }),
		});
		await memoryOf(node1, 1000);
		const crowded = (await owner.caller.metrics.node.capacity()).items.find(
			(i) => i.nodeId === node1,
		);
		expect(crowded).toMatchObject({ committedMiB: 1312, serviceCount: 2, level: "over" });
		expect(crowded?.percent).toBeCloseTo(131.2);

		const unknown = (await owner.caller.metrics.node.capacity()).items.find(
			(i) => i.nodeId === node2,
		);
		expect(unknown).toMatchObject({ totalMiB: null, level: null, committedMiB: 512 });
		expect(
			(await outsider.caller.metrics.node.capacity()).items.every((i) => i.nodeId === foreignNode),
		).toBe(true);
	});
});
