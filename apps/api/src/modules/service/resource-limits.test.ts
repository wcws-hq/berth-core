import { DesiredWorkloadSchema, evaluateDesiredWorkload } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";

describe("organization resource ceilings", () => {
	let h: Harness;
	let owner: Actor;
	let envId: string;
	let nodeId: string;
	let counter = 0;

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Limits");
		owner = await h.addUser(orgId, "owner");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Limits" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Production" }))
			.id;
	});
	afterAll(async () => {
		await h.close();
	});

	const create = (spec: Record<string, unknown>) =>
		owner.caller.service.create({
			environmentId: envId,
			name: `limited-${++counter}`,
			spec: sampleSpec(nodeId, spec),
		});

	it("starts with no limits, so existing organizations are unchanged", async () => {
		const policy = await owner.caller.settings.get();
		expect(policy).toMatchObject({
			maxMemoryMiB: null,
			maxCpuMillis: null,
			maxVolumes: null,
			maxVolumeGiB: null,
		});
		await create({
			resources: { cpuMillis: 8000, memoryMiB: 65_536 },
			volumes: [
				{ name: "a", mountPath: "/a", sizeGiB: 500 },
				{ name: "b", mountPath: "/b", sizeGiB: 500 },
			],
		});
	});

	it("refuses a service above the memory, CPU, volume count or volume size ceiling, naming the field", async () => {
		await owner.caller.settings.update({
			maxMemoryMiB: 1024,
			maxCpuMillis: 2000,
			maxVolumes: 1,
			maxVolumeGiB: 10,
		});
		const cases: [string, Record<string, unknown>][] = [
			["resources.memoryMiB", { resources: { cpuMillis: 500, memoryMiB: 2048 } }],
			["resources.cpuMillis", { resources: { cpuMillis: 4000, memoryMiB: 512 } }],
			[
				"volumes",
				{
					volumes: [
						{ name: "a", mountPath: "/a", sizeGiB: 1 },
						{ name: "b", mountPath: "/b", sizeGiB: 1 },
					],
				},
			],
			["volumes.0.sizeGiB", { volumes: [{ name: "a", mountPath: "/a", sizeGiB: 50 }] }],
		];
		for (const [path, spec] of cases) {
			let message = "";
			try {
				await create(spec);
			} catch (e) {
				message = e instanceof Error ? e.message : "";
			}
			expect(message, path).toContain(path);
		}
		// At the ceiling is fine.
		await create({
			resources: { cpuMillis: 2000, memoryMiB: 1024 },
			volumes: [{ name: "a", mountPath: "/a", sizeGiB: 10 }],
		});
	});

	it("re-checks the limits when an existing service is updated, and lets a limit of 0 volumes through when it has none", async () => {
		await owner.caller.settings.update({ maxVolumes: 0 });
		expect(
			await codeOf(() => create({ volumes: [{ name: "a", mountPath: "/a", sizeGiB: 1 }] })),
		).toBe("UNPROCESSABLE_CONTENT");
		const ok = await create({ resources: { cpuMillis: 500, memoryMiB: 512 } });
		await owner.caller.settings.update({ maxMemoryMiB: 256 });
		expect(
			await codeOf(() =>
				owner.caller.service.update({
					id: ok.id,
					spec: sampleSpec(nodeId, { resources: { cpuMillis: 500, memoryMiB: 512 } }),
				}),
			),
		).toBe("UNPROCESSABLE_CONTENT");
	});

	it("validates the limits themselves and clears them with null", async () => {
		await expect(owner.caller.settings.update({ maxMemoryMiB: 1 })).rejects.toThrow();
		await expect(owner.caller.settings.update({ maxVolumeGiB: 0 })).rejects.toThrow();
		const cleared = await owner.caller.settings.update({
			maxMemoryMiB: null,
			maxCpuMillis: null,
			maxVolumes: null,
			maxVolumeGiB: null,
		});
		expect(cleared.maxMemoryMiB).toBeNull();
		await create({ resources: { cpuMillis: 8000, memoryMiB: 65_536 } });
	});

	it("is enforced again by a node from what the desired workload carries", () => {
		const workload = (resourcePolicy: Record<string, number | null>) =>
			DesiredWorkloadSchema.parse({
				workloadId: "svc_1",
				revisionId: "rev_1",
				orgSlug: "o",
				projectSlug: "p",
				environmentSlug: "e",
				name: "web",
				image: `nginx:1.27.2@sha256:${"a".repeat(64)}`,
				spec: {
					replicas: 1,
					ports: [{ container: 80 }],
					resources: { cpuMillis: 4000, memoryMiB: 4096 },
					volumes: [
						{ name: "a", mountPath: "/a", sizeGiB: 50 },
						{ name: "b", mountPath: "/b", sizeGiB: 1 },
					],
				},
				resourcePolicy,
			});
		const codes = (w: ReturnType<typeof workload>) => evaluateDesiredWorkload(w).map((v) => v.code);
		expect(codes(workload({}))).not.toContain("MEMORY_EXCEEDS_POLICY");
		expect(
			codes(workload({ maxMemoryMiB: 1024, maxCpuMillis: 1000, maxVolumes: 1, maxVolumeGiB: 10 })),
		).toEqual(
			expect.arrayContaining([
				"MEMORY_EXCEEDS_POLICY",
				"CPU_EXCEEDS_POLICY",
				"VOLUMES_EXCEED_POLICY",
				"VOLUME_SIZE_EXCEEDS_POLICY",
			]),
		);
	});
});
