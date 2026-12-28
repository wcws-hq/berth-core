import { describe, expect, it } from "vitest";
import { headlineStats, type Overview } from "./dashboard-model";

const base: Overview = {
	nodes: { total: 3, online: 2, offline: 1, pending: 0, revoked: 0 },
	services: { total: 5, running: 3, degraded: 1, failed: 1, stopped: 0, starting: 0, unknown: 0 },
	resources: {
		nodesReporting: 2,
		cpuPercentAvg: 12.345,
		memoryUsedBytes: 2 * 1024 ** 3,
		memoryTotalBytes: 8 * 1024 ** 3,
	},
	deployments: { total: 4, succeeded: 3, failed: 1, rolledBack: 0, active: 0 },
};

describe("headlineStats", () => {
	it("states each number with its context", () => {
		const [nodes, services, deployments, cpu] = headlineStats(base);
		expect(nodes).toMatchObject({ value: 2, hint: "of 3, 1 not connected" });
		expect(services).toMatchObject({ value: 3, hint: "of 5, 2 failed or degraded" });
		expect(deployments).toMatchObject({ value: 4, hint: "3 succeeded, 1 failure" });
		expect(cpu).toMatchObject({ value: 12.3, unit: "%", hint: "2.00 GiB of 8.00 GiB memory" });
	});

	it("reads cleanly for an empty installation", () => {
		const empty: Overview = {
			nodes: { total: 0, online: 0, offline: 0, pending: 0, revoked: 0 },
			services: {
				total: 0,
				running: 0,
				degraded: 0,
				failed: 0,
				stopped: 0,
				starting: 0,
				unknown: 0,
			},
			resources: {
				nodesReporting: 0,
				cpuPercentAvg: null,
				memoryUsedBytes: 0,
				memoryTotalBytes: 0,
			},
			deployments: { total: 0, succeeded: 0, failed: 0, rolledBack: 0, active: 0 },
		};
		expect(headlineStats(empty).map((s) => s.hint)).toEqual([
			"None connected yet",
			"No services yet",
			"Nothing deployed today",
			"No server is reporting",
		]);
	});

	it("mentions running deployments and starting services when there are any", () => {
		const busy: Overview = {
			...base,
			nodes: { ...base.nodes, offline: 0 },
			services: { ...base.services, failed: 0, degraded: 0, starting: 2 },
			deployments: { ...base.deployments, active: 2 },
		};
		const [nodes, services, deployments] = headlineStats(busy);
		expect(nodes?.hint).toBe("of 3, all connected");
		expect(services?.hint).toBe("of 5, 2 starting");
		expect(deployments?.hint).toBe("3 succeeded, 1 failure, 2 running");
	});
});
