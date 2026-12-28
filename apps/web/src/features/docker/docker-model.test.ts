import type { ContainerSummary } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { availableActions, managedRows } from "./docker-model";

const container = (over: Partial<ContainerSummary>): ContainerSummary => ({
	id: "c1",
	name: "web-1",
	image: "nginx:1.27",
	state: "running",
	status: "Up",
	managed: true,
	workload: {
		workloadId: "svc_web",
		org: "acme",
		project: "shop",
		environment: "prod",
		name: "web",
	},
	labelCount: 3,
	labels: {},
	cpuMillis: null,
	memoryMiB: null,
	createdAt: null,
	...over,
});

describe("docker model", () => {
	it("groups managed containers per service, counts running replicas and links known services", () => {
		const rows = managedRows(
			[
				container({ id: "a" }),
				container({ id: "b", state: "exited" }),
				container({
					id: "c",
					workload: {
						workloadId: "svc_api",
						org: "acme",
						project: "shop",
						environment: "prod",
						name: "api",
					},
				}),
			],
			new Map([["svc_web", "prj_1"]]),
		);
		expect(rows.map((r) => [r.name, r.containers, r.running, r.projectId])).toEqual([
			["api", 1, 1, null],
			["web", 2, 1, "prj_1"],
		]);
	});

	it("leaves unmanaged containers out and offers only sensible actions", () => {
		expect(managedRows([container({ managed: false, workload: null })], new Map())).toEqual([]);
		expect(availableActions({ containers: 2, running: 0 })).toEqual(["start"]);
		expect(availableActions({ containers: 2, running: 1 })).toEqual(["restart", "stop"]);
	});
});
