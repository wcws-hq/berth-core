import { PassThrough } from "node:stream";
import type { ImportJobSpec } from "@wcws/runtime";
import { scopeName } from "@wcws/runtime";
import type Docker from "dockerode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildImportContainerOptions, importVolumeName } from "../src/container-spec";
import { Engine } from "../src/engine";
import { killJobContainers, runImportJob } from "../src/import-job";

const frame = (channel: "stdout" | "stderr", text: string): Buffer => {
	const data = Buffer.from(text);
	const header = Buffer.alloc(8);
	header.writeUInt8(channel === "stderr" ? 2 : 1, 0);
	header.writeUInt32BE(data.length, 4);
	return Buffer.concat([header, data]);
};

type Script = { frames?: Buffer[]; exit?: number };

function fakeDocker(script: Script = {}) {
	const state = {
		created: [] as Docker.ContainerCreateOptions[],
		removed: [] as string[],
		killed: [] as string[],
		volumes: [] as string[],
	};
	const exit = Promise.withResolvers<{ StatusCode: number }>();
	const logs = new PassThrough();
	const container = {
		id: "ctr_job",
		start: async () => {
			setImmediate(() => {
				for (const f of script.frames ?? []) logs.write(f);
				if (script.exit !== undefined) {
					logs.end();
					exit.resolve({ StatusCode: script.exit });
				}
			});
		},
		wait: () => exit.promise,
		kill: async () => {
			state.killed.push("ctr_job");
			logs.end();
			exit.resolve({ StatusCode: 137 });
		},
		logs: async () => logs,
	};
	const docker = {
		createContainer: async (options: Docker.ContainerCreateOptions) => {
			state.created.push(options);
			return container;
		},
		getContainer: (id: string) => ({
			...container,
			kill: async () => {
				state.killed.push(id);
			},
			remove: async () => {
				state.removed.push(id);
			},
		}),
		getImage: () => ({ inspect: async () => ({}) }),
		getVolume: (name: string) => ({
			inspect: async () => {
				state.volumes.push(name);
				return {};
			},
		}),
		listContainers: async () => [{ Id: "ctr_stray" }],
	} as unknown as Docker;
	return { state, engine: new Engine(docker, "10.0.0.0/16") };
}

const spec = (over: Partial<ImportJobSpec> = {}): ImportJobSpec => ({
	jobId: "dbi_abc-import",
	phase: "import",
	ref: {
		workloadId: "svc_1",
		orgSlug: "acme",
		projectSlug: "shop",
		environmentSlug: "prod",
		name: "db",
	},
	image: `postgres:17.12@sha256:${"b".repeat(64)}`,
	command: ["bash", "-c", "pg_dump | psql"],
	env: { SRC_PASSWORD: "hunter2-hunter2", SRC_HOST: "old.example.com" },
	extraHosts: ["old.example.com:93.184.216.34"],
	workVolume: false,
	memoryMiB: 1024,
	timeoutSec: 30,
	...over,
});

afterEach(() => vi.useRealTimers());

describe("the import container options", () => {
	const options = buildImportContainerOptions(spec(), "wcws-import-x");

	it("joins the target's environment network and is locked down", () => {
		expect(options.HostConfig).toMatchObject({
			NetworkMode: scopeName(spec().ref),
			Privileged: false,
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges:true"],
			ReadonlyRootfs: true,
			RestartPolicy: { Name: "no" },
			ExtraHosts: ["old.example.com:93.184.216.34"],
			Memory: 1024 * 1024 * 1024,
		});
		expect(options.HostConfig?.PortBindings).toBeUndefined();
		expect(options.HostConfig?.Mounts).toEqual([]);
	});

	it("runs the command as the entrypoint and carries credentials only in the environment", () => {
		expect(options.Entrypoint).toEqual(["bash", "-c", "pg_dump | psql"]);
		expect(options.Cmd).toEqual([]);
		expect(options.Env).toContain("SRC_PASSWORD=hunter2-hunter2");
		expect(options.Env).toContain("HOME=/tmp");
		expect(JSON.stringify(options.Entrypoint)).not.toContain("hunter2");
		expect(options.Labels).toMatchObject({
			"wcws.io/job-id": "dbi_abc-import",
			"wcws.io/job-phase": "import",
		});
	});

	it("mounts only the job's own volume, and only when the phase needs it", () => {
		const withVolume = buildImportContainerOptions(spec({ workVolume: true }), "n");
		expect(withVolume.HostConfig?.Mounts).toEqual([
			{
				Type: "volume",
				Source: importVolumeName("dbi_abc-import"),
				Target: "/work",
				ReadOnly: false,
			},
		]);
	});
});

describe("running an import phase", () => {
	const hooks = (lines: string[]) => ({
		onLog: (l: string) => lines.push(l),
		signal: new AbortController().signal,
	});

	it("logs output, collects result lines instead of logging them, and removes the container", async () => {
		const fake = fakeDocker({
			frames: [
				frame("stdout", "copying\n@berth backup\t/work/x\t10\nprogress"),
				frame("stdout", " done\n"),
			],
			exit: 0,
		});
		const lines: string[] = [];
		const result = await runImportJob(
			fake.engine,
			spec({ workVolume: true }),
			hooks(lines),
			new AbortController().signal,
		);
		expect(result).toMatchObject({
			exitCode: 0,
			timedOut: false,
			canceled: false,
			results: ["backup\t/work/x\t10"],
			volume: importVolumeName("dbi_abc-import"),
		});
		expect(lines).toEqual(["copying", "progress done"]);
		expect(fake.state.removed).toEqual(["ctr_job"]);
		expect(fake.state.created).toHaveLength(1);
	});

	it("removes credential values from the log", async () => {
		const fake = fakeDocker({
			frames: [frame("stderr", "failed: password hunter2-hunter2 rejected\n")],
			exit: 1,
		});
		const lines: string[] = [];
		const result = await runImportJob(
			fake.engine,
			spec(),
			hooks(lines),
			new AbortController().signal,
		);
		expect(result.exitCode).toBe(1);
		expect(lines.join("\n")).not.toContain("hunter2-hunter2");
		expect(lines.join("\n")).toContain("[redacted]");
	});

	it("kills a job that runs past its timeout and reports timedOut", async () => {
		vi.useFakeTimers();
		const fake = fakeDocker({});
		const pending = runImportJob(
			fake.engine,
			spec({ timeoutSec: 5 }),
			hooks([]),
			new AbortController().signal,
		);
		await vi.advanceTimersByTimeAsync(6000);
		const result = await pending;
		expect(result).toMatchObject({ timedOut: true, exitCode: 124 });
		expect(fake.state.killed).toContain("ctr_job");
		expect(fake.state.removed).toEqual(["ctr_job"]);
	});

	it("a cancel kills the container and answers canceled, with the output so far", async () => {
		const fake = fakeDocker({ frames: [frame("stdout", "@berth info\tpostgres\t1\t1\t1\n")] });
		const cancel = new AbortController();
		const pending = runImportJob(fake.engine, spec(), hooks([]), cancel.signal);
		await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));
		cancel.abort();
		const result = await pending;
		expect(result).toMatchObject({ canceled: true, timedOut: false });
		expect(fake.state.killed).toContain("ctr_job");
		expect(fake.state.removed).toEqual(["ctr_job"]);
	});

	it("an abort of the agent itself still throws", async () => {
		const fake = fakeDocker({});
		const stop = new AbortController();
		const pending = runImportJob(
			fake.engine,
			spec(),
			{ onLog: () => undefined, signal: stop.signal },
			new AbortController().signal,
		);
		await new Promise((r) => setImmediate(r));
		stop.abort();
		await expect(pending).rejects.toThrow();
		expect(fake.state.removed).toEqual(["ctr_job"]);
	});

	it("kills containers it is not tracking by job label", async () => {
		const fake = fakeDocker();
		expect(await killJobContainers(fake.engine, "dbi_abc-import")).toBe(true);
		expect(fake.state.killed).toEqual(["ctr_stray"]);
	});
});
