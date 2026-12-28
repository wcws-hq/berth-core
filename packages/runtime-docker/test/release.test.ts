import { PassThrough } from "node:stream";
import { isAppError, LOCAL_IMAGE_PREFIX } from "@wcws/shared";
import type Docker from "dockerode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReleaseContainerOptions } from "../src/container-spec";
import { Engine } from "../src/engine";
import { LineSplitter, runReleaseContainer } from "../src/release";
import { DockerRuntime } from "../src/runtime";
import { desiredWorkload } from "./fixtures";

const frame = (channel: "stdout" | "stderr", text: string): Buffer => {
	const data = Buffer.from(text);
	const header = Buffer.alloc(8);
	header.writeUInt8(channel === "stderr" ? 2 : 1, 0);
	header.writeUInt32BE(data.length, 4);
	return Buffer.concat([header, data]);
};

type Script = {
	/** Output the container prints once it started, in order. */
	frames?: Buffer[];
	/** Exit code once the output is written. Absent: it runs until it is killed. */
	exit?: number;
	startError?: Error;
	createError?: Error;
};

/** A Docker daemon that only knows what a release container needs; every call is recorded. */
function fakeDocker(script: Script = {}) {
	const state = {
		created: [] as Docker.ContainerCreateOptions[],
		removed: [] as string[],
		killed: [] as string[],
		joined: [] as string[],
		started: 0,
	};
	const exit = Promise.withResolvers<{ StatusCode: number }>();
	const logs = new PassThrough();
	const container = {
		id: "ctr_release",
		start: async () => {
			if (script.startError) throw script.startError;
			state.started++;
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
			state.killed.push("ctr_release");
			logs.end();
			exit.resolve({ StatusCode: 137 });
		},
		logs: async () => logs,
	};
	const docker = {
		createContainer: async (options: Docker.ContainerCreateOptions) => {
			if (script.createError) throw script.createError;
			state.created.push(options);
			return container;
		},
		getContainer: (id: string) => ({
			...container,
			remove: async () => {
				state.removed.push(id);
			},
		}),
		getNetwork: (name: string) => ({
			connect: async () => {
				state.joined.push(name);
			},
		}),
	} as unknown as Docker;
	return { state, engine: new Engine(docker, "10.0.0.0/16"), docker };
}

const run = (
	script: Script,
	over: Parameters<typeof desiredWorkload>[0] = {},
	opts: { timeoutSec?: number; signal?: AbortSignal } = {},
) => {
	const fake = fakeDocker(script);
	const lines: string[] = [];
	const result = runReleaseContainer(fake.engine, desiredWorkload(over), {
		command: ["npx", "prisma", "db", "push"],
		timeoutSec: opts.timeoutSec ?? 30,
		onLog: (line) => lines.push(line),
		signal: opts.signal ?? new AbortController().signal,
	});
	return { ...fake, lines, result };
};

afterEach(() => vi.useRealTimers());

describe("the release container options", () => {
	const desired = desiredWorkload({
		env: { NODE_ENV: "production" },
		secrets: { DATABASE_URL: "postgres://app:pw@db:5432/app" },
		spec: {
			command: ["node"],
			args: ["server.js"],
			workdir: "/app",
			user: "1000:1000",
			ports: [{ container: 80, publish: { hostPort: 18080 } }],
			health: { type: "cmd", command: ["true"] },
			volumes: [{ name: "data", mountPath: "/data", sizeGiB: 1 }],
			restartPolicy: "always",
			resources: { cpuMillis: 250, memoryMiB: 64 },
		},
		top: { publishPolicy: { allowPublishedPorts: true } },
	});
	const options = buildReleaseContainerOptions(
		desired,
		["npx", "prisma", "db", "push"],
		"wcws-release-x",
	);

	it("runs the command as the entrypoint of the new image, replacing the start command", () => {
		expect(options.Image).toBe(desired.image);
		expect(options.Entrypoint).toEqual(["npx", "prisma", "db", "push"]);
		expect(options.Cmd).toEqual([]);
		expect(options.name).toBe("wcws-release-x");
	});

	it("carries the environment, the secrets, the user, the working directory and the limits", () => {
		expect(options.Env).toContain("NODE_ENV=production");
		expect(options.Env).toContain("DATABASE_URL=postgres://app:pw@db:5432/app");
		expect(options.User).toBe("1000:1000");
		expect(options.WorkingDir).toBe("/app");
		expect(options.HostConfig?.Memory).toBe(64 * 1024 * 1024);
		expect(options.HostConfig?.NanoCpus).toBe(250 * 1_000_000);
		expect(options.HostConfig?.NetworkMode).toMatch(/^wcws-/);
	});

	it("publishes nothing, has no health check and never restarts", () => {
		expect(options.HostConfig?.PortBindings).toBeUndefined();
		expect(options.ExposedPorts).toBeUndefined();
		expect(options.Healthcheck).toBeUndefined();
		expect(options.HostConfig?.RestartPolicy).toEqual({ Name: "no" });
	});

	it("mounts only the named volumes of the spec, read-write", () => {
		expect(options.HostConfig?.Mounts).toEqual([
			{ Type: "volume", Source: expect.stringContaining("data"), Target: "/data", ReadOnly: false },
		]);
	});

	it("is a job for the sweep and never looks like a replica of the workload", () => {
		expect(options.Labels).toMatchObject({
			"wcws.io/managed": "true",
			"wcws.io/component": "job",
			"wcws.io/routing": "",
			"wcws.io/scaling": "",
		});
	});

	it("keeps the security controls of the workload", () => {
		expect(options.HostConfig?.CapDrop).toEqual(["ALL"]);
		expect(options.HostConfig?.Privileged).toBe(false);
		expect(options.HostConfig?.SecurityOpt).toEqual(["no-new-privileges:true"]);
	});
});

describe("LineSplitter", () => {
	it("joins pieces into lines per channel and keeps the rest for the end", () => {
		const s = new LineSplitter();
		expect(s.push("stdout", "hel")).toEqual([]);
		expect(s.push("stdout", "lo\nwor")).toEqual(["hello"]);
		expect(s.push("stderr", "err\n")).toEqual(["err"]);
		expect(s.flush()).toEqual(["wor"]);
	});

	it("shows what a terminal would: the last state of a progress line, no blank lines", () => {
		const s = new LineSplitter();
		expect(s.push("stdout", "10%\r50%\r100%\n\n\nnext\r\n")).toEqual(["100%", "next"]);
	});
});

describe("runReleaseContainer", () => {
	it("streams the output of both channels line by line and reports exit code 0", async () => {
		const r = run({
			frames: [frame("stdout", "Applying schema\nDone in 1s\n"), frame("stderr", "warn: x\n")],
			exit: 0,
		});
		expect(await r.result).toMatchObject({ exitCode: 0, timedOut: false });
		expect(r.lines).toEqual(["Applying schema", "Done in 1s", "warn: x"]);
		expect(r.state.started).toBe(1);
	});

	it("reports a failing command as a result with its exit code, not as an error", async () => {
		const r = run({ frames: [frame("stderr", "P1001: cannot reach database\n")], exit: 1 });
		expect(await r.result).toMatchObject({ exitCode: 1, timedOut: false });
		expect(r.lines).toEqual(["P1001: cannot reach database"]);
	});

	it("removes the secret values from the output, also when one is split across chunks", async () => {
		const secret = "s3cr3t-token-value";
		const r = run(
			{
				frames: [frame("stdout", "connecting with s3cr3t-"), frame("stdout", "token-value now\n")],
				exit: 0,
			},
			{ secrets: { API_TOKEN: secret } },
		);
		await r.result;
		expect(r.lines.join("\n")).not.toContain(secret);
		expect(r.lines).toEqual(["connecting with [redacted] now"]);
	});

	it("joins the extra networks before it starts", async () => {
		const r = run(
			{ exit: 0 },
			{ spec: { extraNetworks: ["shared-db"] }, top: { allowExtraNetworks: true } },
		);
		await r.result;
		expect(r.state.joined).toEqual(["shared-db"]);
	});

	it("removes the container after success, after a failure and after a start error", async () => {
		const ok = run({ exit: 0 });
		await ok.result;
		expect(ok.state.removed).toEqual(["ctr_release"]);

		const bad = run({ exit: 3 });
		await bad.result;
		expect(bad.state.removed).toEqual(["ctr_release"]);

		const broken = run({ startError: new Error("exec format error") });
		await expect(broken.result).rejects.toThrow(/failed to start: exec format error/);
		expect(broken.state.removed).toEqual(["ctr_release"]);
		expect(broken.state.started).toBe(0);
	});

	it("says so when the container cannot be created, with nothing left to remove", async () => {
		const r = run({ createError: new Error("no such image") });
		await expect(r.result).rejects.toThrow(/could not be created: no such image/);
		expect(r.state.removed).toEqual([]);
	});

	it("kills a command that runs past its time limit and reports exit code 124", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const r = run({ frames: [frame("stdout", "still working\n")] }, {}, { timeoutSec: 5 });
		await vi.advanceTimersByTimeAsync(4_900);
		expect(r.state.killed).toEqual([]);
		await vi.advanceTimersByTimeAsync(200);
		expect(await r.result).toMatchObject({ exitCode: 124, timedOut: true });
		expect(r.state.killed).toEqual(["ctr_release"]);
		expect(r.state.removed).toEqual(["ctr_release"]);
		expect(r.lines).toEqual(["still working"]);
	});

	it("kills the container and throws when the operation is cancelled", async () => {
		const controller = new AbortController();
		const r = run({}, {}, { signal: controller.signal });
		await vi.waitFor(() => expect(r.state.started).toBe(1));
		controller.abort();
		await expect(r.result).rejects.toThrow();
		expect(r.state.killed).toEqual(["ctr_release"]);
		expect(r.state.removed).toEqual(["ctr_release"]);
	});

	it("never creates a container when it was cancelled before it began", async () => {
		const controller = new AbortController();
		controller.abort();
		const r = run({ exit: 0 }, {}, { signal: controller.signal });
		await expect(r.result).rejects.toThrow();
		expect(r.state.created).toEqual([]);
	});
});

describe("DockerRuntime.release", () => {
	const LOCAL = `${LOCAL_IMAGE_PREFIX}acme/shop-prod-web:r1-abcd1234`;
	const hooks = () => ({
		command: ["true"],
		timeoutSec: 10,
		onLog: () => undefined,
		signal: new AbortController().signal,
	});

	it("refuses a workload the policy refuses, before it touches the engine", async () => {
		const calls: string[] = [];
		const docker = new Proxy(
			{},
			{
				get: (_t, prop) => () => {
					calls.push(String(prop));
					throw new Error("the engine must not be called");
				},
			},
		) as unknown as Docker;
		const runtime = new DockerRuntime({ dataDir: "/nonexistent-wcws-test", docker });
		const err = await runtime
			.release(desiredWorkload({ spec: { extraNetworks: ["shared-db"] } }), hooks())
			.then(
				() => undefined,
				(e: unknown) => e,
			);
		if (!isAppError(err)) throw new Error(`expected an error, got ${String(err)}`);
		expect(err.code).toBe("POLICY_VIOLATION");
		expect(calls).toEqual([]);
	});

	it("fails with a clear message when the image built on this node is gone, without running anything", async () => {
		const created: unknown[] = [];
		const docker = {
			getNetwork: () => ({ inspect: async () => ({ Id: "net" }) }),
			getImage: () => ({
				inspect: async () => {
					throw Object.assign(new Error("no such image"), { statusCode: 404 });
				},
			}),
			createContainer: async (o: unknown) => created.push(o),
		} as unknown as Docker;
		const runtime = new DockerRuntime({ dataDir: "/nonexistent-wcws-test", docker });
		await expect(runtime.release(desiredWorkload({ image: LOCAL }), hooks())).rejects.toThrow(
			/no longer here/,
		);
		expect(created).toEqual([]);
	});
});
