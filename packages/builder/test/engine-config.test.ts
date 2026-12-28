import { Readable } from "node:stream";
import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { engineBuild, enginePush } from "../src/docker";
import { loadLimits } from "../src/limits";
import { scanContainerOptions, scanTarget, TRIVY_CACHE_VOLUME } from "../src/trivy";
import { LogSink, makeScrubber } from "../src/util";

function sink(lines: string[] = []) {
	return new LogSink((l) => lines.push(l), makeScrubber([]), 1_000_000, 1000);
}

function asDocker(fake: object): Docker {
	return fake as unknown as Docker;
}

function jsonStream(events: object[]): AsyncIterable<Buffer> {
	return Readable.from(events.map((e) => Buffer.from(`${JSON.stringify(e)}\r\n`)));
}

describe("engineBuild options", () => {
	it("caps resources, uses the default bridge network and never asks for host networking", async () => {
		let captured: Record<string, unknown> = {};
		const docker = asDocker({
			buildImage: async (_ctx: unknown, opts: Record<string, unknown>) => {
				captured = opts;
				return jsonStream([{ stream: "Step 1/1 : FROM scratch\n" }, { aux: { ID: "sha256:x" } }]);
			},
		});
		const lines: string[] = [];
		await engineBuild(docker, {
			context: Readable.from([]),
			tag: "localhost:5001/a/b:1",
			dockerfile: "Dockerfile",
			buildArgs: { A: "1" },
			labels: { l: "v" },
			signal: new AbortController().signal,
			sink: sink(lines),
		});
		const limits = loadLimits({});
		expect(captured).toMatchObject({
			t: "localhost:5001/a/b:1",
			dockerfile: "Dockerfile",
			buildargs: { A: "1" },
			labels: { l: "v" },
			rm: true,
			forcerm: true,
			networkmode: "default",
			memory: limits.buildMemoryBytes,
			memswap: limits.buildMemoryBytes,
			cpuperiod: 100_000,
			cpuquota: limits.buildCpus * 100_000,
		});
		expect(captured.networkmode).not.toBe("host");
		expect(
			Object.keys(captured).filter((k) => /privileged|securityopt|extrahosts/i.test(k)),
		).toEqual([]);
		expect(captured.abortSignal).toBeInstanceOf(AbortSignal);
		expect(lines).toEqual(["Step 1/1 : FROM scratch"]);
	});

	it("passes the build target through and omits it when absent", async () => {
		const seen: Record<string, unknown>[] = [];
		const docker = asDocker({
			buildImage: async (_ctx: unknown, opts: Record<string, unknown>) => {
				seen.push(opts);
				return jsonStream([{ aux: { ID: "sha256:x" } }]);
			},
		});
		const base = {
			context: Readable.from([]),
			tag: "localhost:5001/a/b:1",
			dockerfile: "Dockerfile",
			buildArgs: {},
			labels: {},
			signal: new AbortController().signal,
			sink: sink(),
		};
		await engineBuild(docker, { ...base, target: "production" });
		await engineBuild(docker, { ...base, context: Readable.from([]) });
		expect(seen[0]?.target).toBe("production");
		expect(seen[1]).not.toHaveProperty("target");
	});

	it.each(["", "-x", "a b", "a;rm", "a/b", "x".repeat(129)])(
		"rejects the invalid build target %j before calling the engine",
		async (target) => {
			let called = false;
			const docker = asDocker({
				buildImage: async () => {
					called = true;
					return jsonStream([]);
				},
			});
			await expect(
				engineBuild(docker, {
					context: Readable.from([]),
					tag: "localhost:5001/a/b:1",
					dockerfile: "Dockerfile",
					buildArgs: {},
					labels: {},
					target,
					signal: new AbortController().signal,
					sink: sink(),
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(called).toBe(false);
		},
	);

	it("surfaces build errors reported in-band and scrubs them", async () => {
		const docker = asDocker({
			buildImage: async () =>
				jsonStream([
					{ stream: "Step 2/2 : RUN false\n" },
					{ error: "returned a non-zero code: 7 token=test-test-test", errorDetail: { code: 7 } },
				]),
		});
		const lines: string[] = [];
		const scrubbing = new LogSink(
			(l) => lines.push(l),
			makeScrubber(["test-test-test"]),
			1_000_000,
			1000,
		);
		await expect(
			engineBuild(docker, {
				context: Readable.from([]),
				tag: "a:1",
				dockerfile: "Dockerfile",
				buildArgs: {},
				labels: {},
				signal: new AbortController().signal,
				sink: scrubbing,
			}),
		).rejects.toMatchObject({
			code: "RUNTIME_ERROR",
			message: "image build failed: returned a non-zero code: 7 token=[redacted]",
		});
		expect(lines).toEqual(["Step 2/2 : RUN false"]);
	});

	it("reports an unreadable build context instead of hanging", async () => {
		const context = new Readable({ read() {} });
		const docker = asDocker({
			buildImage: async (_ctx: unknown, opts: { abortSignal: AbortSignal }) => {
				context.destroy(new Error("ENOENT: file vanished"));
				await new Promise<void>((_, reject) => {
					opts.abortSignal.addEventListener("abort", () => reject(opts.abortSignal.reason), {
						once: true,
					});
				});
				return jsonStream([]);
			},
		});
		await expect(
			engineBuild(docker, {
				context,
				tag: "a:1",
				dockerfile: "Dockerfile",
				buildArgs: {},
				labels: {},
				signal: new AbortController().signal,
				sink: sink(),
			}),
		).rejects.toMatchObject({ code: "RUNTIME_ERROR", message: "could not read the build context" });
	});
});

describe("enginePush", () => {
	const digest = `sha256:${"d".repeat(64)}`;

	function pushDocker(
		events: object[],
		capture: (opts: Record<string, unknown>) => void,
		inspect = {},
	) {
		return asDocker({
			getImage: () => ({
				push: async (opts: Record<string, unknown>) => {
					capture(opts);
					return jsonStream(events);
				},
				inspect: async () => inspect,
			}),
		});
	}

	it("sends credentials as an auth config (header), returns the pushed digest and logs layer state changes once", async () => {
		let opts: Record<string, unknown> = {};
		const lines: string[] = [];
		const docker = pushDocker(
			[
				{ status: "The push refers to repository [localhost:5001/a/b]" },
				{ status: "Pushing", id: "layer1", progress: "[=>  ]" },
				{ status: "Pushing", id: "layer1", progress: "[===>]" },
				{ status: "Pushed", id: "layer1" },
				{ aux: { Tag: "1", Digest: digest, Size: 1234 } },
			],
			(o) => {
				opts = o;
			},
		);
		const result = await enginePush(docker, {
			name: "localhost:5001/a/b",
			tag: "1",
			auth: { server: "localhost:5001", username: "ci", password: "pw-pw-pw-pw" },
			signal: new AbortController().signal,
			sink: sink(lines),
		});
		expect(result).toBe(digest);
		expect(opts.tag).toBe("1");
		expect(opts.authconfig).toEqual({
			username: "ci",
			password: "pw-pw-pw-pw",
			serveraddress: "localhost:5001",
		});
		expect(lines.filter((l) => l === "layer1: Pushing")).toHaveLength(1);
		expect(lines).toContain("layer1: Pushed");
	});

	it("falls back to RepoDigests when the push stream carries no digest", async () => {
		const docker = pushDocker([{ status: "Pushed", id: "l" }], () => undefined, {
			RepoDigests: [`other/x@sha256:${"1".repeat(64)}`, `localhost:5001/a/b@${digest}`],
		});
		await expect(
			enginePush(docker, {
				name: "localhost:5001/a/b",
				tag: "1",
				signal: new AbortController().signal,
				sink: sink(),
			}),
		).resolves.toBe(digest);
	});

	it("fails when no digest can be determined and on in-band push errors", async () => {
		await expect(
			enginePush(
				pushDocker([{ status: "Pushed" }], () => undefined, { RepoDigests: [] }),
				{
					name: "x/y",
					tag: "1",
					signal: new AbortController().signal,
					sink: sink(),
				},
			),
		).rejects.toThrow(/did not report a manifest digest/);
		await expect(
			enginePush(
				pushDocker(
					[{ errorDetail: { message: "unauthorized: authentication required" } }],
					() => undefined,
				),
				{
					name: "x/y",
					tag: "1",
					signal: new AbortController().signal,
					sink: sink(),
				},
			),
		).rejects.toMatchObject({
			code: "RUNTIME_ERROR",
			message: expect.stringContaining("unauthorized"),
		});
	});

	it("sends an empty auth config when the registry needs no credentials", async () => {
		let opts: Record<string, unknown> = {};
		const docker = pushDocker([{ aux: { Digest: digest } }], (o) => {
			opts = o;
		});
		await enginePush(docker, {
			name: "x/y",
			tag: "1",
			signal: new AbortController().signal,
			sink: sink(),
		});
		expect(opts.authconfig).toEqual({});
	});
});

describe("scan container options", () => {
	const remote = scanTarget("ghcr.io/acme/app:1");
	const local = scanTarget("localhost:5001/wcws/app:1");

	it("is hardened: no privileges, no capabilities, read-only root, no socket or host mounts", () => {
		const opts = scanContainerOptions(remote, undefined, 512);
		const host = opts.HostConfig ?? {};
		expect(host.Privileged).toBe(false);
		expect(host.CapDrop).toEqual(["ALL"]);
		expect(host.CapAdd).toBeUndefined();
		expect(host.SecurityOpt).toContain("no-new-privileges");
		expect(host.ReadonlyRootfs).toBe(true);
		expect(host.NetworkMode).toBeUndefined();
		expect(host.PidMode).toBeUndefined();
		expect(host.Binds).toBeUndefined();
		expect(host.Memory).toBeGreaterThan(0);
		expect(host.PidsLimit).toBe(512);
		expect(host.Mounts).toEqual([{ Type: "volume", Source: TRIVY_CACHE_VOLUME, Target: "/cache" }]);
		expect(JSON.stringify(opts)).not.toContain("docker.sock");
		expect(opts.Cmd).toEqual(expect.arrayContaining(["--format", "json", "--image-src", "remote"]));
		expect(opts.Cmd?.at(-1)).toBe("ghcr.io/acme/app:1");
	});

	it("passes registry credentials through the environment only", () => {
		const opts = scanContainerOptions(
			remote,
			{ server: "ghcr.io", username: "bot", password: "hunter2-hunter2" },
			512,
		);
		expect(opts.Env).toEqual(
			expect.arrayContaining(["TRIVY_USERNAME=bot", "TRIVY_PASSWORD=hunter2-hunter2"]),
		);
		expect(JSON.stringify(opts.Cmd)).not.toContain("hunter2");
		expect(JSON.stringify(opts.Labels)).not.toContain("hunter2");
		expect(opts.Env).not.toContain("TRIVY_NON_SSL=true");
	});

	it("targets the host alias over plain http for local registries", () => {
		const opts = scanContainerOptions(local, undefined, 512);
		expect(opts.Cmd?.at(-1)).toBe("host.docker.internal:5001/wcws/app:1");
		expect(opts.Env).toContain("TRIVY_NON_SSL=true");
		expect(opts.HostConfig?.ExtraHosts).toEqual(["host.docker.internal:host-gateway"]);
	});
});
