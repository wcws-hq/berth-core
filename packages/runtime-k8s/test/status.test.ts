import type { V1ContainerStatus, V1Deployment, V1Pod } from "@kubernetes/client-node";
import { LABELS } from "@wcws/runtime";
import { describe, expect, it } from "vitest";
import { aggregateMetrics, mapStatus } from "../src/index";
import { parseQuantity } from "../src/quantity";

const ref = {
	workloadId: "svc_1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "api",
};

function deployment(
	replicas: number,
	status: V1Deployment["status"] = {},
	annotations: Record<string, string> = { "wcws.io/revision-id": "rev_9" },
): V1Deployment {
	return {
		metadata: { name: "api", annotations },
		spec: { replicas, selector: {}, template: {} },
		status,
	};
}

function pod(opts: {
	name?: string;
	phase?: string;
	ready?: boolean;
	waiting?: { reason: string; message?: string };
	lastTerminated?: { exitCode: number; reason?: string; message?: string };
	restarts?: number;
	unschedulable?: string;
}): V1Pod {
	const cs: V1ContainerStatus = {
		name: "app",
		image: "img",
		imageID: "",
		ready: opts.ready ?? false,
		restartCount: opts.restarts ?? 0,
		...(opts.waiting ? { state: { waiting: opts.waiting } } : {}),
		...(opts.lastTerminated ? { lastState: { terminated: { ...opts.lastTerminated } } } : {}),
	};
	return {
		metadata: { name: opts.name ?? "api-abc" },
		status: {
			phase: opts.phase ?? "Running",
			conditions: [
				...(opts.ready ? [{ type: "Ready", status: "True" }] : []),
				...(opts.unschedulable
					? [
							{
								type: "PodScheduled",
								status: "False",
								reason: "Unschedulable",
								message: opts.unschedulable,
							},
						]
					: []),
			],
			containerStatuses: [cs],
		},
	};
}

describe("mapStatus", () => {
	it("is running when every replica is ready and updated", () => {
		const s = mapStatus(ref, deployment(2, { updatedReplicas: 2, replicas: 2 }), [
			pod({ ready: true }),
			pod({ name: "b", ready: true }),
		]);
		expect(s).toMatchObject({
			workloadId: "svc_1",
			revisionId: "rev_9",
			phase: "running",
			readyReplicas: 2,
			desiredReplicas: 2,
		});
		expect(s.message).toBeUndefined();
	});

	it("is stopped when scaled to zero and when the workload is not deployed", () => {
		expect(mapStatus(ref, deployment(0), [])).toMatchObject({
			phase: "stopped",
			desiredReplicas: 0,
		});
		expect(mapStatus(ref, undefined, [])).toMatchObject({
			phase: "stopped",
			message: "Not deployed",
		});
	});

	it("reports ImagePullBackOff as failed with the registry's message", () => {
		const s = mapStatus(ref, deployment(1), [
			pod({
				waiting: {
					reason: "ImagePullBackOff",
					message: 'Back-off pulling image "ghcr.io/acme/api:9": not found',
				},
			}),
		]);
		expect(s.phase).toBe("failed");
		expect(s.message).toContain("ImagePullBackOff");
		expect(s.message).toContain("ghcr.io/acme/api:9");
	});

	it("reports a crash loop with the last exit code and reason", () => {
		const s = mapStatus(ref, deployment(1), [
			pod({
				waiting: { reason: "CrashLoopBackOff" },
				lastTerminated: { exitCode: 137, reason: "OOMKilled" },
				restarts: 4,
			}),
		]);
		expect(s.phase).toBe("failed");
		expect(s.message).toMatch(/crash looping.*exited with code 137, OOMKilled/);
	});

	it("surfaces Pod Security Admission and quota rejections from the ReplicaFailure condition", () => {
		const psa =
			'pods "api-7d9f" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false';
		const s = mapStatus(
			ref,
			deployment(1, {
				conditions: [
					{
						type: "ReplicaFailure",
						status: "True",
						reason: "FailedCreate",
						message: psa,
						lastTransitionTime: new Date(),
						lastUpdateTime: new Date(),
					},
				],
			}),
			[],
		);
		expect(s.phase).toBe("failed");
		expect(s.message).toContain('violates PodSecurity "restricted:latest"');
		expect(s.message).toContain("FailedCreate");
	});

	it("maps creating, starting, unschedulable and absent pods", () => {
		expect(
			mapStatus(ref, deployment(1), [
				pod({ phase: "Pending", waiting: { reason: "ContainerCreating" } }),
			]).phase,
		).toBe("pulling");
		expect(mapStatus(ref, deployment(1), [pod({ phase: "Running" })]).phase).toBe("starting");
		const unsched = mapStatus(ref, deployment(1), [
			pod({ phase: "Pending", unschedulable: "0/1 nodes are available: Insufficient cpu." }),
		]);
		expect(unsched.phase).toBe("pending");
		expect(unsched.message).toContain("Insufficient cpu");
		expect(mapStatus(ref, deployment(1), []).phase).toBe("pending");
	});

	it("distinguishes a rolling update from a degraded set", () => {
		const rolling = mapStatus(ref, deployment(2, { updatedReplicas: 1, replicas: 3 }), [
			pod({ ready: true }),
			pod({ name: "b", ready: true }),
		]);
		expect(rolling).toMatchObject({
			phase: "starting",
			readyReplicas: 2,
			message: "Rolling update in progress",
		});
		const degraded = mapStatus(ref, deployment(2, { updatedReplicas: 2, replicas: 2 }), [
			pod({ ready: true }),
			pod({ name: "b", phase: "Pending" }),
		]);
		expect(degraded).toMatchObject({
			phase: "degraded",
			readyReplicas: 1,
			message: "1/2 replicas ready",
		});
	});

	it("keeps messages within the schema limit", () => {
		const long = "x".repeat(5000);
		const s = mapStatus(ref, deployment(1), [
			pod({ waiting: { reason: "CreateContainerConfigError", message: long } }),
		]);
		expect((s.message ?? "").length).toBeLessThanOrEqual(2000);
	});
});

describe("quantities and metrics", () => {
	it("parses Kubernetes quantities", () => {
		expect(parseQuantity("250m")).toBeCloseTo(0.25);
		expect(parseQuantity("123456789n")).toBeCloseTo(0.123456789);
		expect(parseQuantity("2")).toBe(2);
		expect(parseQuantity("128974848")).toBe(128974848);
		expect(parseQuantity("12Mi")).toBe(12 * 1024 * 1024);
		expect(parseQuantity("1Gi")).toBe(1024 ** 3);
		expect(parseQuantity("1k")).toBe(1000);
		expect(() => parseQuantity("lots")).toThrow(/invalid Kubernetes quantity/);
		expect(() => parseQuantity("5Zz")).toThrow(/unknown quantity suffix/);
	});

	it("sums containers and pods per workload and ignores unmanaged pods", () => {
		const metrics = aggregateMetrics([
			{
				metadata: { name: "a1", namespace: "n", labels: { [LABELS.workloadId]: "svc_1" } },
				containers: [{ name: "app", usage: { cpu: "250m", memory: "64Mi" } }],
			},
			{
				metadata: { name: "a2", namespace: "n", labels: { [LABELS.workloadId]: "svc_1" } },
				containers: [{ name: "app", usage: { cpu: "50000000n", memory: "32768Ki" } }],
			},
			{
				metadata: { name: "b1", namespace: "n", labels: { [LABELS.workloadId]: "svc_2" } },
				containers: [{ name: "app", usage: { cpu: "1", memory: "1Gi" } }],
			},
			{
				metadata: { name: "stray", namespace: "n" },
				containers: [{ name: "x", usage: { cpu: "1", memory: "1Gi" } }],
			},
		]);
		expect(metrics).toEqual([
			{ workloadId: "svc_1", cpuPercent: 30, memoryMiB: 96, netRxBytes: 0, netTxBytes: 0 },
			{ workloadId: "svc_2", cpuPercent: 100, memoryMiB: 1024, netRxBytes: 0, netTxBytes: 0 },
		]);
	});
});
