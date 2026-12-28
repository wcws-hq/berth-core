import { Readable } from "node:stream";
import type { WorkloadRef } from "@wcws/shared";
import type Docker from "dockerode";
import { describe, expect, it, vi } from "vitest";
import { Engine, type JobResult, type JobSpec } from "../src/engine";
import { buildTar } from "../src/tar";
import { archiveVolume, restoreVolume } from "../src/volumes";

const ref: WorkloadRef = {
	workloadId: "wl-1",
	orgSlug: "acme",
	projectSlug: "shop",
	environmentSlug: "prod",
	name: "db",
};
const volume = { name: "data", mountPath: "/var/lib/data" };
const owner = { uid: 70, gid: 70 };
const good = buildTar([
	{ type: "dir", name: "pg", mode: 0o700, ...owner },
	{ type: "file", name: "pg/PG_VERSION", mode: 0o600, ...owner, content: Buffer.from("17\n") },
]);
const setuid = buildTar([
	{ type: "file", name: "su", mode: 0o4755, ...owner, content: Buffer.from("x") },
]);

class FakeEngine extends Engine {
	removedContainers: string[] = [];
	removedVolumes: string[] = [];
	jobs: string[][] = [];
	jobExit = 0;
	failRemoveContainer = false;
	beforeJob: () => Promise<void> = async () => undefined;

	constructor(docker: Docker) {
		super(docker, "10.201.0.0/16");
	}
	override async ensureImage(): Promise<void> {}
	override async removeContainer(id: string): Promise<void> {
		if (this.failRemoveContainer) throw new Error("engine 500");
		this.removedContainers.push(id);
	}
	override async removeVolume(name: string): Promise<void> {
		this.removedVolumes.push(name);
	}
	override async runJob(spec: JobSpec): Promise<JobResult> {
		this.jobs.push(spec.cmd);
		await this.beforeJob();
		return { exitCode: this.jobExit, output: "", timedOut: false };
	}
}

type FakeDockerOptions = {
	archive?: () => Readable;
	put?: (body: Readable) => Promise<void>;
	runningUsers?: number;
};

function fakeEngine(opts: FakeDockerOptions = {}): FakeEngine {
	let helpers = 0;
	const docker = {
		getVolume: () => ({
			inspect: async () => ({
				Labels: {
					"wcws.io/managed": "true",
					"wcws.io/workload-id": ref.workloadId,
					"wcws.io/volume": volume.name,
				},
			}),
		}),
		listContainers: async () => Array.from({ length: opts.runningUsers ?? 0 }, () => ({})),
		createVolume: async () => undefined,
		createContainer: async () => ({
			id: `helper-${++helpers}`,
			getArchive: async () => opts.archive?.() ?? Readable.from([good]),
			putArchive: async (body: Readable) => {
				if (opts.put) return opts.put(body);
				for await (const _chunk of body) {
					// consumed like the engine does
				}
			},
		}),
	} as unknown as Docker;
	return new FakeEngine(docker);
}

const signal = () => new AbortController().signal;
const drain = async (stream: Readable): Promise<Buffer> => {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
};
const restore = (engine: Engine, tar: Buffer, verify?: () => void) =>
	restoreVolume({ engine }, ref, volume, Readable.from([tar]), { signal: signal(), verify });

describe("archiveVolume", () => {
	it("streams the engine's tar unchanged and removes the helper when it ends", async () => {
		const engine = fakeEngine();
		const out = await archiveVolume({ engine }, ref, volume, { signal: signal() });
		expect((await drain(out)).equals(good)).toBe(true);
		await vi.waitFor(() => expect(engine.removedContainers).toEqual(["helper-1"]));
	});

	it("fails a tar that stops early instead of storing it as a complete backup", async () => {
		const engine = fakeEngine({ archive: () => Readable.from([good.subarray(0, 700)]) });
		const out = await archiveVolume({ engine }, ref, volume, { signal: signal() });
		await expect(drain(out)).rejects.toThrow(/cannot be backed up completely/);
		await vi.waitFor(() => expect(engine.removedContainers).toEqual(["helper-1"]));
	});

	it("fails a backup a restore would refuse, so it is known before the disaster", async () => {
		const engine = fakeEngine({ archive: () => Readable.from([setuid]) });
		const out = await archiveVolume({ engine }, ref, volume, { signal: signal() });
		await expect(drain(out)).rejects.toThrow(/setuid/);
	});

	it("removes the helper when the consumer gives up", async () => {
		const engine = fakeEngine({ archive: () => Readable.from([good, good]) });
		const out = await archiveVolume({ engine }, ref, volume, { signal: signal() });
		out.destroy();
		await vi.waitFor(() => expect(engine.removedContainers).toEqual(["helper-1"]));
	});
});

describe("restoreVolume", () => {
	it("stages, swaps with find then cp, and always removes the scratch volume", async () => {
		const engine = fakeEngine();
		await restore(engine, good);
		expect(engine.jobs.map((c) => c[0])).toEqual(["find", "cp"]);
		expect(engine.removedVolumes).toHaveLength(1);
		expect(engine.removedVolumes[0]).toMatch(/^wcws-restore-/);
		expect(engine.removedContainers).toEqual(["helper-1"]);
	});

	it("leaves the real volume untouched when the archive is hostile", async () => {
		const engine = fakeEngine();
		await expect(restore(engine, setuid)).rejects.toThrow(/setuid/);
		expect(engine.jobs).toEqual([]);
		expect(engine.removedVolumes).toHaveLength(1);
		expect(engine.removedContainers).toEqual(["helper-1"]);
	});

	it("leaves the real volume untouched when the integrity check fails", async () => {
		const engine = fakeEngine();
		await expect(
			restore(engine, good, () => {
				throw new Error("digest differs");
			}),
		).rejects.toThrow("digest differs");
		expect(engine.jobs).toEqual([]);
		expect(engine.removedVolumes).toHaveLength(1);
	});

	it("reports the real error even when the helper cannot be removed", async () => {
		const engine = fakeEngine();
		engine.failRemoveContainer = true;
		await expect(restore(engine, setuid)).rejects.toThrow(/setuid/);
		expect(engine.removedVolumes).toHaveLength(1);
	});

	it("says the volume may be incomplete when the copy fails, and cleans up", async () => {
		const engine = fakeEngine();
		engine.jobExit = 137;
		await expect(restore(engine, good)).rejects.toThrow(/exited 137.*may be incomplete/s);
		expect(engine.removedVolumes).toHaveLength(1);
	});

	it("refuses while a container uses the volume", async () => {
		const engine = fakeEngine({ runningUsers: 1 });
		await expect(restore(engine, good)).rejects.toThrow(/running container/);
		expect(engine.jobs).toEqual([]);
		expect(engine.removedVolumes).toEqual([]);
	});
});

/** Large enough that the backup stream is still waiting for its consumer, like a real volume. */
const manyChunks = (): Readable => {
	const tar = buildTar([
		{ type: "file", name: "big", mode: 0o600, ...owner, content: Buffer.alloc(4 * 1024 * 1024) },
	]);
	const slices: Buffer[] = [];
	for (let at = 0; at < tar.length; at += 64 * 1024) slices.push(tar.subarray(at, at + 64 * 1024));
	return Readable.from(slices);
};

describe("backup and restore of the same volume", () => {
	it("refuses to swap while a backup of the volume is streaming", async () => {
		const engine = fakeEngine({ archive: manyChunks });
		const out = await archiveVolume({ engine }, ref, volume, { signal: signal() });
		await expect(restore(engine, good)).rejects.toThrow(/backup of volume data is running/);
		expect(engine.jobs).toEqual([]);
		await drain(out);
		await vi.waitFor(() => expect(engine.removedContainers).toContain("helper-1"));
		await restore(engine, good);
		expect(engine.jobs.map((c) => c[0])).toEqual(["find", "cp"]);
	});

	it("refuses to back the volume up while the swap is replacing its files", async () => {
		const engine = fakeEngine();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		engine.beforeJob = () => {
			started.resolve();
			return finish.promise;
		};
		const restoring = restore(engine, good);
		await started.promise;
		await expect(archiveVolume({ engine }, ref, volume, { signal: signal() })).rejects.toThrow(
			/being restored/,
		);
		finish.resolve();
		await restoring;
		const out = await archiveVolume({ engine }, ref, volume, { signal: signal() });
		await drain(out);
	});
});
