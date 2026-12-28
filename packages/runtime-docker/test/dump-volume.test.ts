import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import type { ImportJobSpec } from "@wcws/runtime";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { dumpVolumeName } from "../src/container-spec";
import { Engine } from "../src/engine";
import { runImportJob } from "../src/import-job";
import { tarOfStream } from "../src/tar";

const collect = async (chunks: AsyncIterable<Buffer>): Promise<Buffer> => {
	const parts: Buffer[] = [];
	for await (const chunk of chunks) parts.push(chunk);
	return Buffer.concat(parts);
};

const meta = { name: "dump", mode: 0o440, uid: 999, gid: 999 };

describe("tarOfStream", () => {
	it("writes one file that tar reads back with its content, mode and owner", async () => {
		const content = Buffer.from("x".repeat(1300));
		const archive = await collect(
			tarOfStream(
				{ ...meta, size: content.length },
				Readable.from([content.subarray(0, 700), content.subarray(700)]),
			),
		);
		expect(archive.length % 512).toBe(0);
		const listed = spawnSync("tar", ["-tvf", "-"], { input: archive, encoding: "utf8" });
		expect(listed.status).toBe(0);
		expect(listed.stdout).toContain("-r--r-----");
		expect(listed.stdout).toMatch(/\b1300\b/);
		const extracted = spawnSync("tar", ["-xOf", "-"], { input: archive });
		expect(extracted.stdout.equals(content)).toBe(true);
	});

	it("fails when the stream is shorter or longer than announced, or breaks", async () => {
		const run = (size: number, source: AsyncIterable<Buffer>) =>
			collect(tarOfStream({ ...meta, size }, source));
		await expect(run(10, Readable.from([Buffer.alloc(9)]))).rejects.toThrow("ended early");
		await expect(run(10, Readable.from([Buffer.alloc(11)]))).rejects.toThrow("longer");
		const broken = (async function* () {
			yield Buffer.alloc(10);
			throw new Error("digest mismatch");
		})();
		await expect(run(10, broken)).rejects.toThrow("digest mismatch");
	});
});

const notFound = () => Object.assign(new Error("no such volume"), { statusCode: 404 });

/** An engine whose volumes exist only once created, and whose helper container stores what is put onto it. */
function fakeDocker(exitCode: number) {
	const state = {
		volumes: new Set<string>(),
		archives: [] as Buffer[],
		jobs: [] as Docker.ContainerCreateOptions[],
	};
	const job = {
		id: "ctr_job",
		start: async () => undefined,
		wait: async () => ({ StatusCode: exitCode }),
		kill: async () => undefined,
		logs: async () => Readable.from([]),
	};
	const helper = {
		id: "ctr_helper",
		putArchive: async (archive: Readable) => {
			// Like the engine: the request ends when the stream does, however it ends.
			state.archives.push(await collect(archive).catch(() => Buffer.alloc(0)));
		},
	};
	const docker = {
		createContainer: async (options: Docker.ContainerCreateOptions) => {
			if (options.name?.startsWith("wcws-job-")) return helper;
			state.jobs.push(options);
			return job;
		},
		getContainer: () => ({ ...job, remove: async () => undefined }),
		getImage: () => ({ inspect: async () => ({}) }),
		getVolume: (name: string) => ({
			inspect: async () => {
				if (!state.volumes.has(name)) throw notFound();
				return {};
			},
			remove: async () => {
				state.volumes.delete(name);
			},
		}),
		createVolume: async ({ Name }: { Name: string }) => {
			state.volumes.add(Name);
		},
	} as unknown as Docker;
	return { state, engine: new Engine(docker, "10.0.0.0/16") };
}

const CONTENT = Buffer.from("PGDMP-not-really");
const VOLUME = dumpVolumeName("dbi_abc");

const spec = (dump: ImportJobSpec["dump"]): ImportJobSpec => ({
	jobId: "dbi_abc-check",
	phase: "check",
	ref: {
		workloadId: "svc_1",
		orgSlug: "acme",
		projectSlug: "shop",
		environmentSlug: "prod",
		name: "db",
	},
	image: `postgres:17.12@sha256:${"b".repeat(64)}`,
	command: ["pg_restore", "--list", "/dump/dump"],
	env: {},
	extraHosts: [],
	workVolume: false,
	dump,
	memoryMiB: 512,
	timeoutSec: 30,
});

const fetching = (source: () => Readable, keep: boolean): ImportJobSpec["dump"] => ({
	volumeId: "dbi_abc",
	keep,
	fetch: { sizeBytes: CONTENT.length, open: async () => source() },
});

const run = (engine: Engine, dump: ImportJobSpec["dump"]) =>
	runImportJob(
		engine,
		spec(dump),
		{ onLog: () => undefined, signal: new AbortController().signal },
		new AbortController().signal,
	);

describe("the dump volume of an import job", () => {
	it("receives the file before the job starts, which sees it read-only, and survives a kept success", async () => {
		const fake = fakeDocker(0);
		const result = await run(
			fake.engine,
			fetching(() => Readable.from([CONTENT]), true),
		);
		expect(result.exitCode).toBe(0);
		const extracted = spawnSync("tar", ["-xOf", "-"], { input: fake.state.archives[0] });
		expect(extracted.stdout.equals(CONTENT)).toBe(true);
		expect(fake.state.jobs[0]?.HostConfig?.Mounts).toEqual([
			{ Type: "volume", Source: VOLUME, Target: "/dump", ReadOnly: true },
		]);
		expect(fake.state.volumes.has(VOLUME)).toBe(true);
	});

	it("is removed when the phase that should keep it fails", async () => {
		const fake = fakeDocker(1);
		const result = await run(
			fake.engine,
			fetching(() => Readable.from([CONTENT]), true),
		);
		expect(result.exitCode).toBe(1);
		expect(fake.state.volumes.has(VOLUME)).toBe(false);
	});

	it("is removed after the phase that reads it, whatever the outcome", async () => {
		for (const exitCode of [0, 1]) {
			const fake = fakeDocker(exitCode);
			fake.state.volumes.add(VOLUME);
			await run(fake.engine, { volumeId: "dbi_abc", keep: false });
			expect(fake.state.volumes.has(VOLUME)).toBe(false);
		}
	});

	it("a download that fails its check never reaches a container and leaves no volume", async () => {
		const fake = fakeDocker(0);
		const broken = () =>
			Readable.from(
				(async function* () {
					yield CONTENT;
					throw new Error("does not match its recorded digest");
				})(),
			);
		await expect(run(fake.engine, fetching(broken, true))).rejects.toThrow("recorded digest");
		expect(fake.state.jobs).toEqual([]);
		expect(fake.state.volumes.has(VOLUME)).toBe(false);
	});

	it("refuses to run a phase whose dump volume is gone, and does not leave an empty one behind", async () => {
		const fake = fakeDocker(0);
		await expect(run(fake.engine, { volumeId: "dbi_abc", keep: false })).rejects.toThrow(
			"no longer on this server",
		);
		expect(fake.state.jobs).toEqual([]);
		expect(fake.state.volumes.has(VOLUME)).toBe(false);
	});
});
