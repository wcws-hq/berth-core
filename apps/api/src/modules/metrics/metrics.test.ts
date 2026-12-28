import { metricSample } from "@wcws/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AgentSocket,
	connectOk,
	enrollAgent,
	freePort,
	type Identity,
	waitUntil,
} from "../../../test/agent-client";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { type RunningGateway, startGateway } from "../gateway";
import { MetricsIngestor, pruneMetrics } from "./ingest";
import { resolveRange } from "./service";

const MIB = 1024 * 1024;

describe("heartbeat metrics and the metrics router", () => {
	let h: Harness;
	let owner: Actor;
	let outsider: Actor;
	let gw: RunningGateway;
	let identity: Identity;
	let socket: AgentSocket;
	let serviceId: string;
	let orgId: string;

	beforeAll(async () => {
		const port = await freePort();
		const url = `https://127.0.0.1:${port}`;
		h = await createHarness({ WCWS_GATEWAY_URL: url });
		orgId = await h.createOrg("Metrics");
		owner = await h.addUser(orgId, "owner");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		gw = await startGateway(h.deps, { enrollPerMinute: 100 });
		const { token } = await owner.caller.node.createEnrollToken({
			name: "metrics-node",
			runtime: "docker",
		});
		identity = await enrollAgent(token);
		socket = await connectOk(url, identity);
		await waitUntil(() => gw.hub.isOnline(identity.agentId), "online");
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(identity.agentId),
			})
		).id;
	});
	afterAll(async () => {
		socket.ws.terminate();
		await gw.close();
		await h.close();
	});

	const beat = (over: Record<string, unknown> = {}) =>
		socket.heartbeat({
			workloads: [
				{
					workloadId: serviceId,
					cpuPercent: 42,
					memoryMiB: 256,
					netRxBytes: 1000,
					netTxBytes: 500,
				},
				{
					workloadId: "svc_not_a_service",
					cpuPercent: 99,
					memoryMiB: 1,
					netRxBytes: 0,
					netTxBytes: 0,
				},
			],
			...over,
		});

	it("persists node and service samples, drops workloads that are not services of the org", async () => {
		beat();
		await waitUntil(async () => {
			await gw.metrics.flush();
			return (
				(
					await h.deps.db
						.select()
						.from(metricSample)
						.where(eq(metricSample.nodeId, identity.agentId))
				).length >= 2
			);
		}, "samples to be persisted");
		const rows = await h.deps.db
			.select()
			.from(metricSample)
			.where(eq(metricSample.nodeId, identity.agentId));
		const nodeRow = rows.find((r) => r.serviceId === null);
		const svcRow = rows.find((r) => r.serviceId === serviceId);
		expect(nodeRow).toMatchObject({
			organizationId: orgId,
			cpuPercent: 12.5,
			memoryBytes: 2048 * MIB,
			memoryLimitBytes: 8192 * MIB,
		});
		expect(nodeRow?.diskBytes).toBe(40 * 1024 * MIB);
		expect(svcRow).toMatchObject({
			organizationId: orgId,
			cpuPercent: 42,
			memoryBytes: 256 * MIB,
			netRxBytes: 1000,
			netTxBytes: 500,
		});
		expect(rows.every((r) => r.serviceId === null || r.serviceId === serviceId)).toBe(true);
		// The control plane stamps samples itself; the agent's clock is not trusted.
		expect(Math.abs((nodeRow?.ts.getTime() ?? 0) - Date.now())).toBeLessThan(30_000);
	});

	it("returns chart-ready aligned series for a node and a service", async () => {
		await new Promise((r) => setTimeout(r, 1100));
		beat({
			workloads: [
				{
					workloadId: serviceId,
					cpuPercent: 50,
					memoryMiB: 300,
					netRxBytes: 3000,
					netTxBytes: 900,
				},
			],
		});
		await waitUntil(async () => {
			await gw.metrics.flush();
			return (
				(await h.deps.db.select().from(metricSample).where(eq(metricSample.serviceId, serviceId)))
					.length >= 2
			);
		}, "second sample");

		const node = await owner.caller.metrics.node.series({ nodeId: identity.agentId, stepSec: 5 });
		const lengths = new Set(
			[
				node.t,
				node.cpuPercent,
				node.memoryBytes,
				node.memoryLimitBytes,
				node.diskBytes,
				node.netRxBytesPerSec,
				node.netTxBytesPerSec,
			].map((a) => a.length),
		);
		expect([...lengths]).toHaveLength(1);
		expect(node.stepSec).toBe(5);
		expect(node.t.length).toBeGreaterThan(100);
		expect(node.t.every((t, i) => i === 0 || t - (node.t[i - 1] ?? 0) === 5000)).toBe(true);
		expect(node.cpuPercent.filter((v) => v !== null).every((v) => v === 12.5)).toBe(true);
		expect(node.cpuPercent.some((v) => v !== null)).toBe(true);
		expect(node.memoryLimitBytes.find((v) => v !== null)).toBe(8192 * MIB);

		const svc = await owner.caller.metrics.service.series({ serviceId, stepSec: 5 });
		const cpu = svc.cpuPercent.filter((v): v is number => v !== null);
		expect(cpu.length).toBeGreaterThan(0);
		expect(Math.max(...cpu)).toBeGreaterThanOrEqual(42);
		expect(svc.memoryBytes.some((v) => v !== null && v >= 256 * MIB)).toBe(true);
		expect(svc.from < svc.to).toBe(true);

		// Counters become rates; a counter that went down (restart) yields null rather than a negative rate.
		const wide = await owner.caller.metrics.service.series({ serviceId, stepSec: 5 });
		expect(wide.netRxBytesPerSec.every((v) => v === null || v >= 0)).toBe(true);
	});

	it("bounds the range: at most 1000 points, 31 days, from before to", async () => {
		const to = new Date().toISOString();
		const from = new Date(Date.now() - 30 * 86_400_000).toISOString();
		const big = await owner.caller.metrics.node.series({
			nodeId: identity.agentId,
			from,
			to,
			stepSec: 5,
		});
		expect(big.t.length).toBeLessThanOrEqual(1000);
		expect(big.stepSec).toBeGreaterThan(5);
		expect(
			await codeOf(() =>
				owner.caller.metrics.node.series({
					nodeId: identity.agentId,
					from: new Date(Date.now() - 40 * 86_400_000).toISOString(),
					to,
				}),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() =>
				owner.caller.metrics.node.series({ nodeId: identity.agentId, from: to, to: from }),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() =>
				owner.caller.metrics.node.series({ nodeId: identity.agentId, stepSec: 1 }),
			),
		).toBe("BAD_REQUEST");
		expect(() => resolveRange({}, 1_000_000)).not.toThrow();
		expect(resolveRange({}, 1_000_000).stepSec).toBeGreaterThanOrEqual(5);
	});

	it("does not show another organization's nodes, services or totals", async () => {
		expect(
			await codeOf(() => outsider.caller.metrics.node.series({ nodeId: identity.agentId })),
		).toBe("NOT_FOUND");
		expect(await codeOf(() => outsider.caller.metrics.service.series({ serviceId }))).toBe(
			"NOT_FOUND",
		);
		const empty = await outsider.caller.metrics.overview();
		expect(empty.nodes.total).toBe(0);
		expect(empty.services.total).toBe(0);
		expect(empty.resources).toMatchObject({
			nodesReporting: 0,
			cpuPercentAvg: null,
			memoryUsedBytes: 0,
		});
	});

	it("summarises nodes, services, resources and recent deployments for the dashboard", async () => {
		const status = {
			workloadId: serviceId,
			phase: "running",
			readyReplicas: 1,
			desiredReplicas: 1,
			updatedAt: new Date().toISOString(),
		};
		beat({ statuses: [status] });
		await waitUntil(async () => {
			await gw.metrics.flush();
			return (await owner.caller.metrics.overview()).services.running === 1;
		}, "the running service");
		const o = await owner.caller.metrics.overview();
		expect(o.nodes).toEqual({ total: 1, online: 1, offline: 0, pending: 0, revoked: 0 });
		expect(o.services).toMatchObject({ total: 1, running: 1, failed: 0, unknown: 0 });
		expect(o.resources.nodesReporting).toBe(1);
		expect(o.resources.cpuPercentAvg).toBe(12.5);
		expect(o.resources.memoryUsedBytes).toBe(2048 * MIB);
		expect(o.resources.memoryTotalBytes).toBe(8192 * MIB);
		expect(o.deployments).toEqual({ total: 0, succeeded: 0, failed: 0, rolledBack: 0, active: 0 });

		beat({ statuses: [{ ...status, phase: "failed", readyReplicas: 0 }] });
		await waitUntil(
			async () => (await owner.caller.metrics.overview()).services.failed === 1,
			"the failed service",
		);
	});

	it("prunes samples older than the retention window and keeps recent ones", async () => {
		const old = new Date(Date.now() - 25 * 3_600_000);
		await h.deps.db.insert(metricSample).values({
			organizationId: orgId,
			nodeId: identity.agentId,
			serviceId: null,
			ts: old,
			cpuPercent: 1,
		});
		const before = (await h.deps.db.select().from(metricSample)).length;
		const removed = await pruneMetrics(h.deps.db, 24);
		const after = await h.deps.db.select().from(metricSample);
		expect(removed).toBe(1);
		expect(after).toHaveLength(before - 1);
		expect(after.every((r) => r.ts > old)).toBe(true);
		expect(await pruneMetrics(h.deps.db, 24)).toBe(0);
	});

	it("keeps only the newest samples when the buffer overflows and survives a failing write", async () => {
		const nodeId = await h.addNode(orgId, "overflow");
		const ingestor = new MetricsIngestor(h.deps.db, { maxBuffered: 5 });
		const hb = (cpu: number) => ({
			type: "heartbeat" as const,
			ts: 0,
			node: { cpuPercent: cpu, memoryUsedMiB: 1, memoryTotalMiB: 2 },
			workloads: [],
			statuses: [],
		});
		for (let i = 1; i <= 10; i++)
			ingestor.record(
				{ id: nodeId, organizationId: orgId },
				hb(i),
				new Date(Date.now() - (10 - i) * 1000),
			);
		await ingestor.flush();
		const rows = await h.deps.db.select().from(metricSample).where(eq(metricSample.nodeId, nodeId));
		expect(rows.map((r) => r.cpuPercent).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
			6, 7, 8, 9, 10,
		]);

		// A node that disappears while samples are buffered must not wedge the pipeline.
		ingestor.record({ id: "nod_vanished", organizationId: orgId }, hb(1));
		await expect(ingestor.flush()).resolves.toBeUndefined();
		ingestor.record({ id: nodeId, organizationId: orgId }, hb(77));
		await ingestor.flush();
		const latest = await h.deps.db
			.select()
			.from(metricSample)
			.where(eq(metricSample.nodeId, nodeId));
		expect(latest.some((r) => r.cpuPercent === 77)).toBe(true);
	});

	it("ignores samples and statuses for services placed on another node", async () => {
		const otherNode = await h.addNode(orgId, "elsewhere");
		const project = await owner.caller.project.create({ name: "Other placement" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const foreign = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "foreign",
				spec: sampleSpec(otherNode),
			})
		).id;
		const foreignRows = () =>
			h.deps.db.select().from(metricSample).where(eq(metricSample.serviceId, foreign));
		const sample = { cpuPercent: 77, memoryMiB: 8, netRxBytes: 0, netTxBytes: 0 };

		// The ingestor itself refuses a workload of another node, whoever calls it.
		const ingestor = new MetricsIngestor(h.deps.db);
		ingestor.record(
			{ id: identity.agentId, organizationId: orgId },
			{
				type: "heartbeat",
				ts: Date.now(),
				node: { cpuPercent: 1, memoryUsedMiB: 1, memoryTotalMiB: 2 },
				workloads: [{ workloadId: foreign, ...sample }],
				statuses: [],
			},
		);
		await ingestor.flush();
		expect(await foreignRows()).toHaveLength(0);

		// Over the wire the gateway drops them before the hub and the ingestor see them.
		socket.heartbeat({
			workloads: [{ workloadId: foreign, ...sample }],
			statuses: [
				{
					workloadId: foreign,
					phase: "failed",
					readyReplicas: 0,
					desiredReplicas: 1,
					updatedAt: new Date().toISOString(),
				},
			],
		});
		socket.heartbeat();
		await new Promise((r) => setTimeout(r, 300));
		await gw.metrics.flush();
		expect(await foreignRows()).toHaveLength(0);
		expect(gw.hub.latestStatuses(identity.agentId).some((s) => s.workloadId === foreign)).toBe(
			false,
		);
	});
});
