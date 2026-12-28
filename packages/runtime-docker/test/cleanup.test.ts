import { tmpdir } from "node:os";
import { AppError } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import {
	assertPruneAllowed,
	type DiskMeter,
	type DiskReading,
	diskMeter,
	dockerDataRoots,
	type EngineSnapshot,
	executePrune,
	IMAGE_GRACE_SEC,
	mountOf,
	parseDf,
	parseMountInfo,
	planPrune,
	planToResult,
	takeSnapshot,
} from "../src/resources";
import { archiveHelperOptions, stagingHelperOptions, swapJobs } from "../src/volumes";

const NOW = 2_000_000_000;
const OLD = NOW - 10 * IMAGE_GRACE_SEC;
const M = { "wcws.io/managed": "true" };
const all = {
	untaggedImages: true,
	danglingImages: true,
	unusedImages: true,
	buildCache: true,
	stoppedContainers: true,
	unusedVolumes: true,
};
const none = {
	...all,
	untaggedImages: false,
	danglingImages: false,
	unusedImages: false,
	buildCache: false,
	stoppedContainers: false,
	unusedVolumes: false,
};

const disk = {
	images: { count: 0, sizeBytes: 0, reclaimableBytes: 0 },
	containers: { count: 0, sizeBytes: 0, reclaimableBytes: 0 },
	volumes: { count: 0, sizeBytes: 0, reclaimableBytes: 0 },
	buildCache: { count: 0, sizeBytes: 0, reclaimableBytes: 0 },
	totalBytes: 0,
};

function snapshot(): EngineSnapshot {
	const c = (id: string, labels: Record<string, string>, state = "exited", createdSec = OLD) => ({
		id,
		name: id,
		image: "x",
		imageId: `sha256:in-use-${id}`,
		state,
		status: "",
		labels,
		createdSec,
		volumeNames: [] as string[],
	});
	return {
		containers: [
			{
				...c(
					"running-managed",
					{
						...M,
						"wcws.io/component": "workload",
						"wcws.io/workload-id": "w1",
						"wcws.io/revision": "r2",
					},
					"running",
				),
				imageId: "sha256:used",
				volumeNames: ["vol-used"],
			},
			c(
				"stopped-newest",
				{
					...M,
					"wcws.io/component": "workload",
					"wcws.io/workload-id": "w2",
					"wcws.io/revision": "r2",
				},
				"exited",
				OLD + 10,
			),
			c("stopped-old-rev", {
				...M,
				"wcws.io/component": "workload",
				"wcws.io/workload-id": "w2",
				"wcws.io/revision": "r1",
			}),
			c("job-left", { ...M, "wcws.io/component": "job" }),
			c("edge-stopped", { ...M, "wcws.io/component": "edge-proxy" }),
			c("someone-elses", {}),
			c("too-young", { ...M, "wcws.io/component": "job" }, "exited", NOW - 10),
		],
		images: [
			{ id: "sha256:used", tags: ["app:1"], sizeBytes: 10, labels: M, createdSec: OLD },
			{ id: "sha256:dangling-managed", tags: [], sizeBytes: 20, labels: M, createdSec: OLD },
			{
				id: "sha256:tagged-managed",
				tags: ["wcws/app:2"],
				sizeBytes: 30,
				labels: M,
				createdSec: OLD,
			},
			{
				id: "sha256:legacy-built",
				tags: [],
				sizeBytes: 40,
				labels: { "wcws.io/build-id": "bld_1" },
				createdSec: OLD,
			},
			{ id: "sha256:foreign-dangling", tags: [], sizeBytes: 50, labels: {}, createdSec: OLD },
			{
				id: "sha256:foreign-tagged",
				tags: ["postgres:16"],
				sizeBytes: 60,
				labels: {},
				createdSec: OLD,
			},
			{ id: "sha256:fresh", tags: [], sizeBytes: 70, labels: M, createdSec: NOW - 5 },
			{ id: "sha256:fresh-foreign", tags: [], sizeBytes: 80, labels: {}, createdSec: NOW - 5 },
			// Untagged but a stopped container was created from it.
			{ id: "sha256:in-use-stopped-newest", tags: [], sizeBytes: 90, labels: {}, createdSec: OLD },
		],
		volumes: [
			{
				name: "vol-used",
				labels: { ...M, "wcws.io/workload-id": "w1" },
				sizeBytes: 1,
				refCount: 1,
				createdSec: OLD,
			},
			{
				name: "vol-orphan",
				labels: { ...M, "wcws.io/workload-id": "w9" },
				sizeBytes: 100,
				refCount: 0,
				createdSec: OLD,
			},
			{ name: "vol-foreign", labels: {}, sizeBytes: 5, refCount: 0, createdSec: OLD },
			{
				name: "wcws-edge-certs",
				labels: { ...M, "wcws.io/component": "edge-certs" },
				sizeBytes: 5,
				refCount: 0,
				createdSec: OLD,
			},
			{
				name: "scratch",
				labels: { ...M, "wcws.io/component": "restore-scratch", "wcws.io/workload-id": "w1" },
				sizeBytes: 7,
				refCount: 0,
				createdSec: OLD,
			},
			{
				name: "vol-young",
				labels: { ...M, "wcws.io/workload-id": "w9" },
				sizeBytes: 5,
				refCount: 0,
				createdSec: NOW - 5,
			},
		],
		networks: [],
		disk,
		buildCache: { records: 3, reclaimableBytes: 300 },
	};
}

describe("planPrune only ever picks labelled, unused, aged resources", () => {
	it("selects nothing when no target is chosen", () => {
		const plan = planPrune(snapshot(), none, NOW);
		expect(plan).toEqual({ images: [], containers: [], volumes: [], buildCache: null });
	});

	it("never picks an unlabelled tagged image, container or volume", () => {
		const plan = planPrune(snapshot(), { ...all, untaggedImages: false }, NOW);
		const names = [
			...plan.images.map((i) => i.id),
			...plan.containers.map((i) => i.id),
			...plan.volumes.map((i) => i.id),
		];
		for (const foreign of [
			"sha256:foreign-dangling",
			"sha256:foreign-tagged",
			"someone-elses",
			"vol-foreign",
		]) {
			expect(names).not.toContain(foreign);
		}
	});

	it("picks an untagged image that has no Berth label when untagged images are chosen", () => {
		const ids = planPrune(snapshot(), { ...none, untaggedImages: true }, NOW)
			.images.map((i) => i.id)
			.sort();
		expect(ids).toEqual([
			"sha256:dangling-managed",
			"sha256:foreign-dangling",
			"sha256:legacy-built",
		]);
		// Without the target the same label-less image stays, and so does a tagged foreign image either way.
		expect(
			planPrune(snapshot(), { ...none, danglingImages: true }, NOW).images.map((i) => i.id),
		).not.toContain("sha256:foreign-dangling");
		expect(planPrune(snapshot(), all, NOW).images.map((i) => i.id)).not.toContain(
			"sha256:foreign-tagged",
		);
	});

	it("never picks an untagged image that a container (even a stopped one) was created from", () => {
		const ids = planPrune(snapshot(), all, NOW).images.map((i) => i.id);
		expect(ids).not.toContain("sha256:in-use-stopped-newest");
		expect(ids).not.toContain("sha256:used");
	});

	it("keeps an image a container was created from by name even when the engine reports another id", () => {
		const base = snapshot();
		const snap: EngineSnapshot = {
			...base,
			images: [
				...base.images,
				{
					id: "sha256:web-index",
					tags: ["ghcr.io/acme/web:latest"],
					sizeBytes: 95,
					labels: M,
					createdSec: OLD,
				},
			],
		};
		const named: EngineSnapshot = {
			...snap,
			containers: [
				...snap.containers,
				{
					id: "by-name",
					name: "by-name",
					image: "ghcr.io/acme/web",
					imageId: "sha256:other-digest",
					state: "running",
					status: "",
					labels: {},
					createdSec: OLD,
					volumeNames: [],
				},
			],
		};
		expect(planPrune(named, all, NOW).images.map((i) => i.id)).not.toContain("sha256:web-index");
		expect(planPrune(snap, all, NOW).images.map((i) => i.id)).toContain("sha256:web-index");
	});

	it("keeps untagged images younger than the grace period, labelled or not", () => {
		const ids = planPrune(snapshot(), all, NOW).images.map((i) => i.id);
		expect(ids).not.toContain("sha256:fresh");
		expect(ids).not.toContain("sha256:fresh-foreign");
		expect(
			planPrune(
				snapshot(),
				{ ...none, untaggedImages: true },
				NOW + 2 * IMAGE_GRACE_SEC,
			).images.map((i) => i.id),
		).toContain("sha256:fresh-foreign");
	});

	it("splits dangling from tagged images and keeps in-use and fresh ones", () => {
		expect(
			planPrune(snapshot(), { ...none, danglingImages: true }, NOW)
				.images.map((i) => i.id)
				.sort(),
		).toEqual(["sha256:dangling-managed", "sha256:legacy-built"]);
		expect(
			planPrune(snapshot(), { ...none, unusedImages: true }, NOW).images.map((i) => i.id),
		).toEqual(["sha256:tagged-managed"]);
	});

	it("keeps the newest revision of a stopped workload, the edge proxy and young containers", () => {
		const ids = planPrune(snapshot(), { ...none, stoppedContainers: true }, NOW)
			.containers.map((c) => c.id)
			.sort();
		expect(ids).toEqual(["job-left", "stopped-old-rev"]);
	});

	it("only offers orphaned workload volumes and scratch volumes, never infrastructure", () => {
		const ids = planPrune(snapshot(), { ...none, unusedVolumes: true }, NOW)
			.volumes.map((v) => v.id)
			.sort();
		expect(ids).toEqual(["scratch", "vol-orphan"]);
	});

	it("keeps a volume whose age is unknown", () => {
		const snap = snapshot();
		const aged = {
			...snap,
			volumes: snap.volumes.map((v) => ({ ...v, createdSec: null })),
		};
		expect(planPrune(aged, { ...none, unusedVolumes: true }, NOW).volumes).toEqual([]);
	});

	it("requires confirm for a real volume prune but not for a preview", () => {
		expect(() => assertPruneAllowed(all, false, false)).toThrow(AppError);
		expect(() => assertPruneAllowed(all, true, false)).not.toThrow();
		expect(() => assertPruneAllowed(all, false, true)).not.toThrow();
		expect(() => assertPruneAllowed(none, false, false)).not.toThrow();
	});

	it("reads the engine's df answer even with nulls and missing fields", () => {
		expect(
			parseDf({ Images: null, Volumes: [{ Name: "a", UsageData: { Size: -1, RefCount: 0 } }] })
				.volumes,
		).toEqual([{ name: "a", sizeBytes: null, refCount: 0 }]);
		expect(parseDf("garbage").images).toEqual([]);
	});
});

describe("volume helper containers", () => {
	const secure = (o: ReturnType<typeof archiveHelperOptions>) => {
		expect(o.HostConfig?.CapDrop).toEqual(["ALL"]);
		expect(o.HostConfig?.CapAdd).toBeUndefined();
		expect(o.HostConfig?.NetworkMode).toBe("none");
		expect(o.NetworkDisabled).toBe(true);
		expect(o.HostConfig?.Privileged).toBe(false);
		expect(o.HostConfig?.ReadonlyRootfs).toBe(true);
		expect(o.HostConfig?.SecurityOpt).toContain("no-new-privileges:true");
		expect(o.Labels?.["wcws.io/managed"]).toBe("true");
		expect(o.Image).toMatch(/^busybox:.*@sha256:/);
	};

	it("mounts the volume read-only for a backup with no capabilities and no network", () => {
		const o = archiveHelperOptions("vol-a");
		secure(o);
		expect(o.HostConfig?.Mounts).toEqual([
			{ Type: "volume", Source: "vol-a", Target: "/mnt", ReadOnly: true },
		]);
	});

	it("stages a restore in a scratch volume only", () => {
		const o = stagingHelperOptions("scratch-1");
		secure(o);
		expect(o.HostConfig?.Mounts).toEqual([
			{ Type: "volume", Source: "scratch-1", Target: "/mnt", ReadOnly: false },
		]);
	});

	it("swaps with the scratch volume read-only, a closed capability set and no network", () => {
		const jobs = swapJobs("scratch-1", "real", new AbortController().signal);
		expect(jobs.map((j) => j.cmd[0])).toEqual(["find", "cp"]);
		for (const job of jobs) {
			expect(job.network).toBeUndefined();
			expect(job.capAdd).toEqual(["CHOWN", "FOWNER", "FSETID", "DAC_OVERRIDE"]);
			// A large copy is charged page cache; at the 32 MiB default it is OOM-killed (observed: exit 137).
			expect(job.memoryMiB).toBeGreaterThanOrEqual(256);
			// Both jobs hold the scratch volume, so a prune never sees it as unused mid-restore.
			expect(job.mounts).toContainEqual({
				Type: "volume",
				Source: "scratch-1",
				Target: "/src",
				ReadOnly: true,
			});
		}
	});
});

const containerdInfo = {
	Driver: "overlayfs",
	DockerRootDir: "/var/lib/docker",
	DriverStatus: [["driver-type", "io.containerd.snapshotter.v1"]],
};
const classicInfo = {
	Driver: "overlay2",
	DockerRootDir: "/var/lib/docker",
	DriverStatus: [["Backing Filesystem", "extfs"]],
};

/** Just enough of the engine for the snapshot: one running container and a list of images. */
function engineWith(
	images: unknown[],
	queries: unknown[] = [],
	info: () => Promise<unknown> = async () => containerdInfo,
): Docker {
	return {
		listContainers: async () => [
			{
				Id: "c1",
				Names: ["/web"],
				Image: "app:1",
				ImageID: "sha256:used",
				State: "running",
				Status: "Up",
				Labels: M,
				Created: OLD,
				Mounts: [],
			},
		],
		listImages: async (query: unknown) => {
			queries.push(query);
			return images;
		},
		listVolumes: async () => ({ Volumes: [] }),
		listNetworks: async () => [],
		df: async () => ({ LayersSize: 1000, Images: [{ Containers: 0, Size: 600 }] }),
		info,
	} as unknown as Docker;
}

const engineImage = (over: Record<string, unknown>) => ({
	ParentId: "",
	RepoTags: [],
	Created: OLD,
	Size: 0,
	SharedSize: -1,
	Labels: {},
	...over,
});

describe("usage and images", () => {
	const images = [
		engineImage({ Id: "sha256:used", RepoTags: ["app:1"], Size: 600, SharedSize: 100 }),
		engineImage({ Id: "sha256:left1", Size: 300, SharedSize: 100 }),
		engineImage({
			Id: "sha256:left2",
			RepoTags: ["moby-dangling@sha256:left2"],
			Size: 100,
			SharedSize: 0,
		}),
		engineImage({ Id: "sha256:mid", Size: 50 }),
		engineImage({ Id: "sha256:child", ParentId: "sha256:mid", RepoTags: ["child:1"], Size: 60 }),
	];

	it("lists untagged images, treats the placeholder name as no name and hides intermediate layers", async () => {
		const queries: unknown[] = [];
		const snap = await takeSnapshot(engineWith(images, queries), NOW);
		expect(queries).toEqual([{ all: true, "shared-size": true }]);
		expect(snap.images.map((i) => [i.id, i.tags.length])).toEqual([
			["sha256:used", 1],
			["sha256:left1", 0],
			["sha256:left2", 0],
			["sha256:child", 1],
		]);
	});

	it("never calls an image a container uses reclaimable, and states only the upper bound on the containerd store", async () => {
		const { disk, sharedSizeTrusted } = await takeSnapshot(engineWith(images), NOW);
		expect(sharedSizeTrusted).toBe(false);
		expect(disk.images.count).toBe(4);
		expect(disk.images.sizeBytes).toBe(1000);
		// The two leftovers are all there is to remove (400 bytes in total), not everything the engine lists.
		expect(disk.images.reclaimableMaxBytes).toBe(400);
		// The containerd store's sharing figure does not describe what a removal frees: nothing is certain.
		expect(disk.images.reclaimableBytes).toBe(0);
	});

	it("gives a certain minimum on a classic store, where it is what only each image holds", async () => {
		const snap = await takeSnapshot(
			engineWith(images, [], async () => classicInfo),
			NOW,
		);
		expect(snap.sharedSizeTrusted).toBe(true);
		// 300 - 100 and 100 - 0.
		expect(snap.disk.images).toMatchObject({ reclaimableBytes: 300, reclaimableMaxBytes: 400 });
	});

	it("trusts nothing when the engine cannot describe itself or uses a driver it does not know", async () => {
		const failing = engineWith(images, [], async () => {
			throw new Error("no info");
		});
		expect((await takeSnapshot(failing, NOW)).disk.images.reclaimableBytes).toBe(0);
		const unknown = engineWith(images, [], async () => ({ ...classicInfo, Driver: "stargz" }));
		expect((await takeSnapshot(unknown, NOW)).sharedSizeTrusted).toBe(false);
	});

	it("counts nothing as reclaimable when every image is in use", async () => {
		const snap = await takeSnapshot(engineWith([images[0]]), NOW);
		expect(snap.disk.images).toMatchObject({ reclaimableBytes: 0, reclaimableMaxBytes: 0 });
	});
});

describe("the report of a cleanup", () => {
	const image = (id: string, sizeBytes: number, sharedBytes: number | null) => ({
		id,
		tags: [],
		sizeBytes,
		sharedBytes,
		labels: {},
		createdSec: OLD,
	});
	const planOf = (images: ReturnType<typeof image>[], sharedSizeTrusted: boolean) =>
		planPrune(
			{
				...snapshot(),
				images,
				volumes: [],
				buildCache: { records: 0, reclaimableBytes: 0 },
				sharedSizeTrusted,
			},
			{ ...none, untaggedImages: true },
			NOW,
		);
	const plan = () => planOf([image("sha256:a", 300, 100), image("sha256:b", 100, null)], true);

	it("previews a range: the sum of the sizes at most, what each holds alone at least", () => {
		const preview = planToResult(plan(), true);
		expect(preview).toMatchObject({
			dryRun: true,
			measured: false,
			reclaimedBytes: 200,
			reclaimedMaxBytes: 400,
		});
		expect(preview.images.map((i) => Object.keys(i).sort())).toEqual([
			["id", "name", "sizeBytes"],
			["id", "name", "sizeBytes"],
		]);
	});

	it("does not count layers shared with other images in the lower bound", () => {
		// 250 of the 300 bytes are held by another image too, and the second image is shared completely.
		const shared = planToResult(
			planOf([image("sha256:a", 300, 250), image("sha256:b", 100, 100)], true),
			true,
		);
		expect(shared).toMatchObject({ reclaimedBytes: 50, reclaimedMaxBytes: 400 });
	});

	it("states no lower bound when sharing is unknown or untrusted", () => {
		const unknown = planToResult(planOf([image("sha256:a", 300, null)], true), true);
		expect(unknown).toMatchObject({ reclaimedBytes: 0, reclaimedMaxBytes: 300 });
		const untrusted = planToResult(planOf([image("sha256:a", 300, 0)], false), true);
		expect(untrusted).toMatchObject({ reclaimedBytes: 0, reclaimedMaxBytes: 300 });
	});

	const fakeEngine = (failing: string[] = []): { docker: Docker; removed: string[] } => {
		const removed: string[] = [];
		const docker = {
			getImage: (ref: string) => ({
				remove: async () => {
					if (failing.includes(ref)) throw new Error("conflict: image is in use");
					removed.push(ref);
				},
			}),
		} as unknown as Docker;
		return { docker, removed };
	};
	/** A disk that answers from a script, and the last answer for ever after. Counts how long it was waited on. */
	const diskOf = (script: DiskReading[]): DiskMeter & { waited: number; reads: number } => {
		const disk = {
			waited: 0,
			reads: 0,
			read: async (): Promise<DiskReading> => {
				disk.reads += 1;
				return script.length > 1 ? (script.shift() as DiskReading) : (script[0] as DiskReading);
			},
			wait: async (ms: number) => {
				disk.waited += ms;
			},
		};
		return disk;
	};
	const free = (freeBytes: number): DiskReading => ({ freeBytes });
	const signal = new AbortController().signal;

	it("records the space the disk really got back, not the sum of image sizes", async () => {
		const { docker, removed } = fakeEngine();
		const result = await executePrune(docker, plan(), signal, diskOf([free(10_000), free(10_150)]));
		expect(removed.sort()).toEqual(["sha256:a", "sha256:b"]);
		expect(result).toMatchObject({
			dryRun: false,
			measured: true,
			reclaimedBytes: 150,
			reclaimedMaxBytes: 400,
		});
		expect(result.measuredNote).toBeUndefined();
	});

	it("waits for late garbage collection and stops once the free space stops changing", async () => {
		const disk = diskOf([
			free(10_000), // before
			free(10_100), // first look after the removals
			free(10_300), // containerd is still releasing snapshots
			free(10_500),
			free(10_500),
			free(10_500),
		]);
		const result = await executePrune(fakeEngine().docker, plan(), signal, disk);
		expect(result).toMatchObject({ measured: true, reclaimedBytes: 500 });
		// Two unchanged readings after the last change: four one second waits, not the full ten.
		expect(disk.waited).toBe(4000);
	});

	it("gives the release the full ten seconds when nothing has been freed yet", async () => {
		const disk = diskOf([free(10_000)]);
		const result = await executePrune(fakeEngine().docker, plan(), signal, disk);
		expect(result).toMatchObject({ measured: true, reclaimedBytes: 0 });
		expect(disk.waited).toBe(10_000);
	});

	it("does not count an image that could not be removed and never reports negative space", async () => {
		const { docker } = fakeEngine(["sha256:a"]);
		const result = await executePrune(docker, plan(), signal, diskOf([free(10_000), free(9_000)]));
		expect(result.images.map((i) => i.id)).toEqual(["sha256:b"]);
		expect(result.failed).toEqual([
			{ kind: "image", name: "sha256:a", reason: expect.stringContaining("in use") },
		]);
		expect(result).toMatchObject({ measured: true, reclaimedBytes: 0, reclaimedMaxBytes: 100 });
	});

	it("says why when the disk cannot be read, instead of leaving the figure unexplained", async () => {
		const before = await executePrune(
			fakeEngine().docker,
			plan(),
			signal,
			diskOf([{ unreadable: "no mount found" }]),
		);
		expect(before).toMatchObject({
			measured: false,
			reclaimedBytes: 200,
			measuredNote: "no mount found",
		});
		const after = await executePrune(
			fakeEngine().docker,
			plan(),
			signal,
			diskOf([free(10_000), { unreadable: "statfs failed" }]),
		);
		expect(after).toMatchObject({ measured: false, measuredNote: "statfs failed" });
		const long = await executePrune(
			fakeEngine().docker,
			plan(),
			signal,
			diskOf([{ unreadable: "x".repeat(900) }]),
		);
		expect(long.measuredNote).toHaveLength(300);
	});

	it("measures nothing, and adds no note, when nothing was removed", async () => {
		const disk = diskOf([free(10_000)]);
		const idle = await executePrune(
			fakeEngine(["sha256:a", "sha256:b"]).docker,
			plan(),
			signal,
			disk,
		);
		expect(idle).toMatchObject({ measured: false, reclaimedBytes: 0 });
		expect(idle.measuredNote).toBeUndefined();
		expect(disk.waited).toBe(0);
	});
});

describe("reading the disk", () => {
	// The agent runs as an unprivileged user: /var/lib/docker is root's (mode 0710) and cannot even be opened.
	const table = [
		"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
		"23 22 0:21 / /proc rw - proc proc rw",
		"30 22 8:2 / /var/lib/docker\\040data rw - ext4 /dev/sdb1 rw",
	].join("\n");

	it("places a directory on its mount from the mount table, without opening it", () => {
		const mounts = parseMountInfo(table);
		expect(mountOf("/var/lib/docker", mounts)).toMatchObject({ point: "/", device: "8:1" });
		expect(mountOf("/var/lib/containerd", mounts)).toMatchObject({ point: "/", device: "8:1" });
		expect(mountOf("/var/lib/docker data/overlay", mounts)).toMatchObject({ device: "8:2" });
		// A prefix of a name is not inside it.
		expect(mountOf("/var/lib/docker database", mounts)).toMatchObject({ device: "8:1" });
		expect(mountOf("/proc/self", mounts)).toMatchObject({ point: "/proc" });
		expect(mountOf("/x", [])).toBeUndefined();
	});

	it("reads a directory that cannot be opened through its mount point", async () => {
		// Present but root-only on a real host; here a directory that exists and a table that puts it on "/".
		const reading = await diskMeter([tmpdir()], async () => table).read();
		expect(reading).toMatchObject({ freeBytes: expect.any(Number) });
		if ("freeBytes" in reading) expect(reading.freeBytes).toBeGreaterThan(0);
	});

	it("reads each disk once, and the directory itself when there is no mount table", async () => {
		const once = await diskMeter([tmpdir()], async () => table).read();
		const twice = await diskMeter([tmpdir(), tmpdir()], async () => table).read();
		expect("freeBytes" in once && "freeBytes" in twice).toBe(true);
		const direct = await diskMeter([tmpdir()], async () => {
			throw new Error("no /proc");
		}).read();
		expect(direct).toMatchObject({ freeBytes: expect.any(Number) });
	});

	it("explains itself when no data directory is on this machine", async () => {
		const reading = await diskMeter(["/nowhere/at/all"], async () => table).read();
		expect(reading).toEqual({
			unreadable:
				"Docker's data directory is not on this machine, so the freed space was not measured.",
		});
	});

	it("always looks for containerd's directory too, whatever store the engine reports", async () => {
		const docker = (info: unknown) => ({ info: async () => info }) as unknown as Docker;
		expect(await dockerDataRoots(docker(containerdInfo))).toEqual([
			"/var/lib/docker",
			"/var/lib/containerd",
		]);
		expect(await dockerDataRoots(docker(classicInfo))).toEqual([
			"/var/lib/docker",
			"/var/lib/containerd",
		]);
	});
});
