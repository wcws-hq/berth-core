import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { EDGE_NETWORK, EDGE_PROXY_CONTAINER, scopeName, volumeName } from "@wcws/runtime";
import type { DesiredWorkload, WorkloadRef } from "@wcws/shared";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HELPER_IMAGE } from "../src/constants";
import { DockerRuntime } from "../src/runtime";
import { desiredWorkload } from "./fixtures";

const HTTP_PORT = 18088;
const HTTPS_PORT = 18443;
const ORG = "wcwstest";

const docker = new Docker({ socketPath: process.env.DOCKER_SOCK ?? "/var/run/docker.sock" });
const engineUp = await docker.ping().then(
	() => true,
	() => false,
);
// The proxy container name is fixed by the contract; never clobber one that belongs to a real agent.
const foreignProxy =
	engineUp &&
	(await docker
		.getContainer(EDGE_PROXY_CONTAINER)
		.inspect()
		.then(
			() => true,
			() => false,
		));
const available = engineUp && !foreignProxy;

type Reply = { status: number; body: string };

function get(host: string, path = "/"): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: "127.0.0.1", port: HTTP_PORT, path, headers: { host }, timeout: 4000 },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
				);
			},
		);
		req.on("timeout", () => req.destroy(new Error("request timed out")));
		req.on("error", reject);
		req.end();
	});
}

const nameFrom = (body: string) => /^Name: (.+)$/m.exec(body)?.[1]?.trim();

async function eventually<T>(
	fn: () => Promise<T>,
	check: (v: T) => boolean,
	ms = 15_000,
): Promise<T> {
	const end = Date.now() + ms;
	let last: T | undefined;
	let lastErr: unknown;
	while (Date.now() < end) {
		try {
			last = await fn();
			if (check(last)) return last;
		} catch (err) {
			lastErr = err;
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error(
		`condition not met in ${ms}ms (last: ${JSON.stringify(last)}, error: ${String(lastErr)})`,
	);
}

const refOf = (d: DesiredWorkload): WorkloadRef => ({
	workloadId: d.workloadId,
	orgSlug: d.orgSlug,
	projectSlug: d.projectSlug,
	environmentSlug: d.environmentSlug,
	name: d.name,
});

function hooks(signal: AbortSignal = new AbortController().signal) {
	const messages: string[] = [];
	return { messages, hooks: { onProgress: (m: string) => messages.push(m), signal } };
}

const domainSpec = (host: string, extra: Record<string, unknown> = {}) => ({
	domains: [{ host, port: 80, path: "/", https: true }],
	...extra,
});

async function containersOf(ref: WorkloadRef) {
	return docker.listContainers({
		all: true,
		filters: { label: [`wcws.io/workload-id=${ref.workloadId}`] },
	});
}

describe.skipIf(!available)(
	engineUp
		? "docker runtime (integration)"
		: "docker runtime (integration): Docker Engine not reachable",
	{ timeout: 240_000 },
	() => {
		let dataDir: string;
		let runtime: DockerRuntime;
		let edgeNetworkExisted = false;
		const refs = new Map<string, WorkloadRef>();
		const track = (d: DesiredWorkload) => {
			refs.set(d.workloadId, refOf(d));
			return d;
		};

		beforeAll(async () => {
			dataDir = await mkdtemp(join(tmpdir(), "wcws-rt-docker-"));
			edgeNetworkExisted = await docker
				.getNetwork(EDGE_NETWORK)
				.inspect()
				.then(
					() => true,
					() => false,
				);
			runtime = new DockerRuntime({ dataDir, docker, drainMs: 1500, stableMs: 1500 });
			await runtime.prepare({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT });
		}, 240_000);

		afterAll(async () => {
			for (const ref of refs.values())
				await runtime.remove(ref, { purgeVolumes: true }).catch(() => undefined);
			const leftovers = await docker.listContainers({
				all: true,
				filters: { label: [`wcws.io/org=${ORG}`] },
			});
			for (const c of leftovers)
				await docker
					.getContainer(c.Id)
					.remove({ force: true, v: true })
					.catch(() => undefined);
			await docker
				.getContainer(EDGE_PROXY_CONTAINER)
				.remove({ force: true, v: true })
				.catch(() => undefined);
			await docker
				.getVolume("wcws-edge-acme")
				.remove()
				.catch(() => undefined);
			if (!edgeNetworkExisted)
				await docker
					.getNetwork(EDGE_NETWORK)
					.remove()
					.catch(() => undefined);
			await rm(dataDir, { recursive: true, force: true });
		}, 240_000);

		it("prepares the edge proxy idempotently and hardened", async () => {
			const before = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
			await runtime.prepare({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT });
			const after = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
			expect(after.Id).toBe(before.Id);
			expect(after.State.Running).toBe(true);
			expect(after.HostConfig.PortBindings?.["80/tcp"]?.[0]).toEqual({
				HostIp: "127.0.0.1",
				HostPort: String(HTTP_PORT),
			});
			expect((await get("nothing.localhost")).status).toBe(404);
			await runtime.ping();
			const info = await runtime.info();
			expect(info.cpus).toBeGreaterThan(0);
			expect(info.memoryMiB).toBeGreaterThan(0);
		});

		it("recreates the proxy when its configuration drifts", async () => {
			const before = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
			await runtime.prepare({
				httpPort: HTTP_PORT,
				httpsPort: HTTPS_PORT,
				acmeEmail: "ops@example.com",
			});
			const withAcme = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
			expect(withAcme.Id).not.toBe(before.Id);
			expect(withAcme.Config.Labels["wcws.io/acme"]).toBe("true");
			expect(withAcme.Mounts.some((m) => m.Name === "wcws-edge-acme")).toBe(true);
			await runtime.prepare({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT });
			const back = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
			expect(back.Id).not.toBe(withAcme.Id);
			expect((await get("nothing.localhost")).status).toBe(404);
		});

		it("rejects bad ingress options", async () => {
			await expect(runtime.prepare({ httpPort: 70000, httpsPort: 1 })).rejects.toThrow(
				/valid TCP ports/,
			);
			await expect(
				runtime.prepare({ httpPort: 1, httpsPort: 2, acmeEmail: "not an email" }),
			).rejects.toThrow(/email/);
		});

		describe("strategies", () => {
			const host = "whoami.localhost";
			const mk = (revision: string, strategy: string, extra: Record<string, unknown> = {}) =>
				track(
					desiredWorkload({
						name: "who",
						revisionId: revision,
						spec: {
							...domainSpec(host),
							strategy: { type: strategy, canaryPercent: 50, healthGateSec: 5, autoRollback: true },
							...extra,
						},
					}),
				);
			const ref = refOf(mk("rev_a", "rolling"));

			it("deploys the first revision and serves it through the proxy", async () => {
				const { hooks: h, messages } = hooks();
				const status = await runtime.apply(mk("rev_a", "rolling"), h);
				expect(status).toMatchObject({
					phase: "running",
					readyReplicas: 1,
					desiredReplicas: 1,
					revisionId: "rev_a",
				});
				const reply = await eventually(
					() => get(host),
					(r) => r.status === 200,
				);
				expect(nameFrom(reply.body)).toBe("rev_a");
				expect(messages.length).toBeGreaterThan(0);
				const ingressFiles = await readdir(join(dataDir, "traefik", "dynamic"));
				expect(ingressFiles).toHaveLength(1);
				expect(ingressFiles.every((f) => f.endsWith(".yml"))).toBe(true);
			});

			it("answers a second domain path and http to https is not forced for *.localhost", async () => {
				const reply = await get(host, "/anything");
				expect(reply.status).toBe(200);
				expect(await get("unknown.localhost")).toMatchObject({ status: 404 });
			});

			it("rolls out a new revision without dropping requests", async () => {
				const failures: string[] = [];
				let running = true;
				const poller = (async () => {
					while (running) {
						try {
							const r = await get(host);
							if (r.status !== 200) failures.push(`status ${r.status}`);
						} catch (err) {
							failures.push(String(err));
						}
						await new Promise((r) => setTimeout(r, 80));
					}
				})();
				const status = await runtime.apply(mk("rev_b", "rolling"), hooks().hooks);
				running = false;
				await poller;
				expect(status.revisionId).toBe("rev_b");
				expect(failures).toEqual([]);
				expect(nameFrom((await get(host)).body)).toBe("rev_b");
				expect(await containersOf(ref)).toHaveLength(1);
			});

			it("switches blue/green after the new set is healthy", async () => {
				const { hooks: h, messages } = hooks();
				await runtime.apply(mk("rev_c", "bluegreen"), h);
				expect(messages.some((m) => m.includes("switching traffic"))).toBe(true);
				expect(nameFrom((await get(host)).body)).toBe("rev_c");
				expect(await containersOf(ref)).toHaveLength(1);
			});

			it("splits canary traffic by weight, then promotes", async () => {
				const { hooks: h, messages } = hooks();
				const applying = runtime.apply(mk("rev_d", "canary"), h);
				await eventually(
					async () => messages.some((m) => m.startsWith("Canary receives")),
					(v) => v,
					60_000,
				);
				await new Promise((r) => setTimeout(r, 1500)); // proxy reload
				const seen: Record<string, number> = {};
				for (let i = 0; i < 80; i++) {
					const n = nameFrom((await get(host)).body) ?? "none";
					seen[n] = (seen[n] ?? 0) + 1;
				}
				await applying;
				expect(seen.rev_c).toBeGreaterThan(20);
				expect(seen.rev_d).toBeGreaterThan(20);
				expect((seen.rev_c ?? 0) + (seen.rev_d ?? 0)).toBe(80);
				expect(nameFrom((await get(host)).body)).toBe("rev_d");
				expect(await containersOf(ref)).toHaveLength(1);
			});

			it("recreate replaces the revision", async () => {
				await runtime.apply(mk("rev_e", "recreate"), hooks().hooks);
				expect(
					nameFrom(
						(
							await eventually(
								() => get(host),
								(r) => r.status === 200,
							)
						).body,
					),
				).toBe("rev_e");
				expect(await containersOf(ref)).toHaveLength(1);
			});

			it("scales replicas and spreads load across them", async () => {
				const status = await runtime.apply(mk("rev_f", "rolling", { replicas: 3 }), hooks().hooks);
				expect(status).toMatchObject({ phase: "running", readyReplicas: 3, desiredReplicas: 3 });
				const hostnames = new Set<string>();
				for (let i = 0; i < 30; i++) {
					const m = /^Hostname: (.+)$/m.exec((await get(host)).body);
					if (m?.[1]) hostnames.add(m[1]);
				}
				expect(hostnames.size).toBeGreaterThan(1);
				expect(await containersOf(ref)).toHaveLength(3);
			});

			it("re-applying the same revision is idempotent", async () => {
				const before = (await containersOf(ref)).map((c) => c.Id).sort();
				const status = await runtime.apply(mk("rev_f", "rolling", { replicas: 3 }), hooks().hooks);
				expect(status.phase).toBe("running");
				expect((await containersOf(ref)).map((c) => c.Id).sort()).toEqual(before);
			});

			describe("failure handling keeps the previous revision serving", () => {
				const stillServing = async () => {
					// Recreate has a brief gap while the proxy reloads the restored route.
					const reply = await eventually(
						() => get(host),
						(r) => r.status === 200,
					);
					expect(nameFrom(reply.body)).toBe("rev_f");
					expect(await containersOf(ref)).toHaveLength(3);
				};

				for (const strategy of ["rolling", "bluegreen", "canary", "recreate"]) {
					it(`${strategy}: unpullable image`, async () => {
						const bad = mk("rev_bad_img", strategy, { replicas: 3 });
						const failing = { ...bad, image: "traefik/whoami:v0.0.0-does-not-exist" };
						await expect(runtime.apply(failing, hooks().hooks)).rejects.toThrow(
							/Pulling .* failed/,
						);
						await stillServing();
					});

					it(`${strategy}: container that crashes on start`, async () => {
						const bad = mk("rev_crash", strategy, {
							replicas: 3,
							args: ["--definitely-not-a-flag"],
						});
						const error = await runtime.apply(bad, hooks().hooks).catch((e: Error) => e);
						expect(error).toBeInstanceOf(Error);
						expect((error as Error).message).toMatch(
							/failed:.*(exited with code|crash-looping|restarted during startup)/s,
						);
						expect((error as Error).message).toMatch(/previous revision is still serving/);
						await stillServing();
					});

					it(`${strategy}: failing health check`, async () => {
						const bad = mk("rev_unhealthy", strategy, {
							replicas: 3,
							health: {
								type: "http",
								path: "/",
								port: 9,
								intervalSec: 1,
								timeoutSec: 1,
								retries: 2,
								startPeriodSec: 0,
							},
						});
						const error = await runtime.apply(bad, hooks().hooks).catch((e: Error) => e);
						expect((error as Error).message).toMatch(/did not become healthy/);
						await stillServing();
					});
				}

				it("without autoRollback the failed containers stay for inspection", async () => {
					const bad = mk("rev_keep", "bluegreen", {
						replicas: 3,
						args: ["--definitely-not-a-flag"],
						strategy: {
							type: "bluegreen",
							canaryPercent: 50,
							healthGateSec: 5,
							autoRollback: false,
						},
					});
					await expect(runtime.apply(bad, hooks().hooks)).rejects.toThrow(
						/Automatic rollback is disabled/,
					);
					expect((await get(host)).status).toBe(200);
					const all = await containersOf(ref);
					expect(all.length).toBeGreaterThan(3);
					// A later good deploy removes the leftovers.
					await runtime.apply(mk("rev_g", "rolling", { replicas: 3 }), hooks().hooks);
					expect(await containersOf(ref)).toHaveLength(3);
					expect(nameFrom((await get(host)).body)).toBe("rev_g");
				});

				it("a cancelled deployment is rolled back", async () => {
					const controller = new AbortController();
					const { hooks: h, messages } = hooks(controller.signal);
					const applying = runtime.apply(mk("rev_cancel", "bluegreen", { replicas: 3 }), h);
					await eventually(
						async () => messages.some((m) => m.startsWith("Waiting")),
						(v) => v,
						30_000,
					);
					controller.abort();
					await expect(applying).rejects.toThrow(/cancelled/);
					expect(await containersOf(ref)).toHaveLength(3);
					expect(nameFrom((await get(host)).body)).toBe("rev_g");
				});
			});

			it("a failed first deployment leaves nothing behind", async () => {
				const first = track(
					desiredWorkload({
						name: "never",
						spec: { args: ["--definitely-not-a-flag"], ...domainSpec("never.localhost") },
					}),
				);
				await expect(runtime.apply(first, hooks().hooks)).rejects.toThrow(/no previous revision/);
				expect(await containersOf(refOf(first))).toHaveLength(0);
				expect((await get("never.localhost")).status).toBe(404);
			});

			it("reports status, restarts, stops and removes", async () => {
				const [initial] = await runtime.status([ref]);
				expect(initial?.phase).toBe("running");
				await runtime.restart(ref);
				await eventually(
					() => runtime.status([ref]).then((s) => s[0]),
					(s) => s?.phase === "running",
				);
				expect((await get(host)).status).toBe(200);

				await runtime.stop(ref);
				expect((await runtime.status([ref]))[0]?.phase).toBe("stopped");
				expect((await get(host)).status).toBe(404);
				expect(await readdir(join(dataDir, "traefik", "dynamic"))).toHaveLength(0);

				await runtime.restart(ref);
				await eventually(
					() => get(host),
					(r) => r.status === 200,
				);

				await runtime.remove(ref, { purgeVolumes: false });
				expect(await containersOf(ref)).toHaveLength(0);
				expect(await readdir(join(dataDir, "traefik", "dynamic"))).toHaveLength(0);
				expect((await get(host)).status).toBe(404);
				expect((await runtime.status([ref]))[0]?.phase).toBe("stopped");
				await expect(docker.getNetwork(scopeName(ref)).inspect()).rejects.toThrow();
			});
		});

		describe("workloads that need a shell image", () => {
			const sleeper = (name: string, extra: Record<string, unknown> = {}, revision = "rev_1") =>
				track(
					desiredWorkload({
						name,
						revisionId: revision,
						image: HELPER_IMAGE,
						env: {},
						spec: { ports: [], command: ["sleep"], args: ["3600"], ...extra },
					}),
				);

			it("execStream passes stdin (Buffer and Readable), env and reports exit codes", async () => {
				const d = sleeper("exec-a");
				await runtime.apply(d, hooks().hooks);
				const ref = refOf(d);

				const viaBuffer = await runtime.execStream(ref, ["cat"], {
					stdin: Buffer.from("hello buffer"),
				});
				const out: Buffer[] = [];
				for await (const c of viaBuffer.stdout) out.push(c as Buffer);
				expect(Buffer.concat(out).toString()).toBe("hello buffer");
				expect(await viaBuffer.wait()).toEqual({ exitCode: 0, stderr: "" });

				const lines = Array.from({ length: 2000 }, (_, i) => `row ${i}\n`);
				const viaStream = await runtime.execStream(ref, ["cat"], { stdin: Readable.from(lines) });
				let size = 0;
				for await (const c of viaStream.stdout) size += (c as Buffer).length;
				expect(size).toBe(lines.join("").length);
				await viaStream.wait();

				const failing = await runtime.execStream(
					ref,
					["sh", "-c", "echo boom >&2; printenv GREETING; exit 3"],
					{
						env: { GREETING: "hi" },
					},
				);
				let stdout = "";
				for await (const c of failing.stdout) stdout += (c as Buffer).toString();
				const result = await failing.wait();
				expect(stdout.trim()).toBe("hi");
				expect(result.exitCode).toBe(3);
				expect(result.stderr).toContain("boom");
			});

			it("exec opens an interactive TTY with input and resize", async () => {
				const d = sleeper("exec-a");
				const ref = refOf(d);
				const session = await runtime.exec(ref, ["sh"], { cols: 100, rows: 30 });
				let collected = "";
				const reader = (async () => {
					for await (const chunk of session.output) collected += chunk.text;
				})();
				session.write("echo hello-$((20+22))\n");
				// Busybox stty cannot read the window size on Docker Desktop, so resize is only checked
				// for not breaking the session.
				session.resize(120, 40);
				session.write("echo still-$((1+1))\n");
				await eventually(
					async () => collected,
					(c) => c.includes("still-2"),
				);
				session.write("exit\n");
				await reader;
				session.close();
			});

			it("exec fails clearly when nothing is running", async () => {
				const d = sleeper("exec-none");
				await expect(runtime.exec(refOf(d), ["sh"], { cols: 80, rows: 24 })).rejects.toThrow();
			});

			it("streams and demultiplexes logs, honouring tail and abort", async () => {
				const d = sleeper("logger", {
					command: ["sh", "-c"],
					args: ["echo out-1; echo err-1 >&2; while true; do echo tick; sleep 1; done"],
				});
				await runtime.apply(d, hooks().hooks);
				const ref = refOf(d);

				const tail: string[] = [];
				for await (const c of runtime.logs(ref, {
					tail: 100,
					follow: false,
					signal: new AbortController().signal,
				})) {
					tail.push(`${c.channel}:${c.text.trim()}`);
				}
				expect(tail).toContain("stdout:out-1");
				expect(tail).toContain("stderr:err-1");

				const controller = new AbortController();
				const live: string[] = [];
				const started = Date.now();
				for await (const c of runtime.logs(ref, {
					tail: 0,
					follow: true,
					signal: controller.signal,
				})) {
					live.push(c.text.trim());
					if (live.length >= 2) controller.abort();
				}
				expect(live.every((l) => l === "tick")).toBe(true);
				expect(Date.now() - started).toBeLessThan(10_000);
			});

			it("reports metrics for running workloads", async () => {
				const metrics = await runtime.metrics();
				const mine = metrics.find((m) => m.workloadId === "svc_exec-a");
				expect(mine).toBeDefined();
				expect(mine?.memoryMiB).toBeGreaterThan(0);
				expect(mine?.cpuPercent).toBeGreaterThanOrEqual(0);
				expect(mine?.netRxBytes).toBeGreaterThanOrEqual(0);
				expect(mine?.netTxBytes).toBeGreaterThanOrEqual(0);
			});

			it("hands new volumes to the workload user and keeps data across a recreate", async () => {
				const spec = {
					volumes: [{ name: "data", mountPath: "/data", sizeGiB: 1 }],
					command: ["sh", "-c"],
					args: ["echo run-$WHOAMI_NAME >> /data/log.txt; sleep 3600"],
					env: {},
				};
				const first = sleeper(
					"persist",
					{
						...spec,
						strategy: { type: "recreate", canaryPercent: 10, healthGateSec: 5, autoRollback: true },
					},
					"rev_1",
				);
				const ref = refOf(first);
				const run = async (d: DesiredWorkload) => {
					await runtime.apply(d, hooks().hooks);
					const stream = await runtime.execStream(ref, [
						"sh",
						"-c",
						"stat -c %u:%g /data; cat /data/log.txt",
					]);
					let text = "";
					for await (const c of stream.stdout) text += (c as Buffer).toString();
					await stream.wait();
					return text.trim().split("\n");
				};
				const lines1 = await run(first);
				expect(lines1[0]).toBe("10001:10001");
				expect(lines1).toHaveLength(2);

				const second = sleeper(
					"persist",
					{ ...spec, strategy: first.spec.strategy, env: { WHOAMI_NAME: "two" } },
					"rev_2",
				);
				const lines2 = await run(second);
				expect(lines2[0]).toBe("10001:10001");
				expect(lines2).toHaveLength(3);

				await runtime.remove(ref, { purgeVolumes: false });
				await expect(docker.getVolume(volumeName(ref, "data")).inspect()).resolves.toBeDefined();
				await runtime.remove(ref, { purgeVolumes: true });
				await expect(docker.getVolume(volumeName(ref, "data")).inspect()).rejects.toThrow();
			});

			it("resolves internal workloads by name inside the environment network", async () => {
				const backend = track(
					desiredWorkload({
						name: "backend",
						spec: { exposure: "internal" },
						env: { WHOAMI_NAME: "backend-svc" },
					}),
				);
				await runtime.apply(backend, hooks().hooks);
				const client = sleeper("client");
				await runtime.apply(client, hooks().hooks);
				const stream = await runtime.execStream(refOf(client), [
					"wget",
					"-q",
					"-O-",
					"http://backend:80/",
				]);
				let body = "";
				for await (const c of stream.stdout) body += (c as Buffer).toString();
				expect((await stream.wait()).exitCode).toBe(0);
				expect(nameFrom(body)).toBe("backend-svc");
				const edge = (
					await docker.getContainer((await containersOf(refOf(backend)))[0]?.Id ?? "").inspect()
				).NetworkSettings.Networks;
				expect(Object.keys(edge)).not.toContain(EDGE_NETWORK);
			});

			it("scales to zero replicas by stopping the workload", async () => {
				const d = sleeper("zero", { replicas: 0 });
				const status = await runtime.apply(d, hooks().hooks);
				expect(status.phase).toBe("stopped");
			});
		});

		describe("refuses unsafe specs", () => {
			it("re-checks policy and creates nothing", async () => {
				const d = track(
					desiredWorkload({ name: "unsafe", spec: { security: { capabilitiesAdd: ["CHOWN"] } } }),
				);
				await expect(runtime.apply(d, hooks().hooks)).rejects.toThrow(/Capability CHOWN/);
				expect(await containersOf(refOf(d))).toHaveLength(0);
			});

			it("refuses baseline specs that the control plane did not approve", async () => {
				const d = track(
					desiredWorkload({ name: "unsafe2", spec: { security: { profile: "baseline" } } }),
				);
				await expect(runtime.apply(d, hooks().hooks)).rejects.toThrow(/baseline/);
			});

			it("refuses a route path that could inject Traefik rules before creating anything", async () => {
				const d = track(
					desiredWorkload({
						name: "inject",
						spec: {
							domains: [
								{ host: "x.localhost", port: 80, path: "/a`) || Host(`b.com", https: false },
							],
						},
					}),
				);
				await expect(runtime.apply(d, hooks().hooks)).rejects.toThrow(/not allowed/);
				expect(await containersOf(refOf(d))).toHaveLength(0);
			});
		});

		describe("environment isolation", () => {
			const envX = () =>
				track(
					desiredWorkload({
						name: "iso-a",
						environmentSlug: "envx",
						spec: domainSpec("iso-a.localhost"),
					}),
				);
			const envY = () =>
				track(
					desiredWorkload({
						name: "iso-b",
						environmentSlug: "envy",
						spec: domainSpec("iso-b.localhost"),
					}),
				);

			/** Exit code of a command run from a throwaway container on `network`. */
			async function probeFrom(network: string, cmd: string[]): Promise<number> {
				const container = await docker.createContainer({
					Image: HELPER_IMAGE,
					Cmd: cmd,
					User: "65534:65534",
					Labels: { "wcws.io/org": ORG, "wcws.io/managed": "true" },
					HostConfig: {
						NetworkMode: network,
						CapDrop: ["ALL"],
						ReadonlyRootfs: true,
						Memory: 32 * 1024 * 1024,
					},
				});
				try {
					await container.start();
					const result = (await container.wait()) as { StatusCode: number };
					return result.StatusCode;
				} finally {
					await container.remove({ force: true });
				}
			}

			const proxyNetworks = async () =>
				Object.keys(
					(await docker.getContainer(EDGE_PROXY_CONTAINER).inspect()).NetworkSettings.Networks,
				);

			it("keeps public workloads of different environments unreachable from each other", async () => {
				const a = envX();
				const b = envY();
				await runtime.apply(a, hooks().hooks);
				await runtime.apply(b, hooks().hooks);
				expect(
					nameFrom(
						(
							await eventually(
								() => get("iso-a.localhost"),
								(r) => r.status === 200,
							)
						).body,
					),
				).toBe("rev_1");
				expect(
					(
						await eventually(
							() => get("iso-b.localhost"),
							(r) => r.status === 200,
						)
					).status,
				).toBe(200);

				const netA = scopeName(refOf(a));
				const netB = scopeName(refOf(b));
				expect(netA).not.toBe(netB);
				const bContainer = (await containersOf(refOf(b)))[0];
				const bInfo = await docker.getContainer(bContainer?.Id ?? "").inspect();
				const bName = bInfo.Name.replace(/^\//, "");
				const bIp = bInfo.NetworkSettings.Networks[netB]?.IPAddress ?? "";
				expect(bIp).not.toBe("");
				expect(Object.keys(bInfo.NetworkSettings.Networks)).toEqual([netB]);

				// Control: the same probe works from B's own environment.
				expect(await probeFrom(netB, ["nc", "-z", "-w", "2", bName, "80"])).toBe(0);
				expect(await probeFrom(netA, ["nc", "-z", "-w", "2", bName, "80"])).not.toBe(0);
				expect(await probeFrom(netA, ["nc", "-z", "-w", "2", bIp, "80"])).not.toBe(0);

				const attached = await proxyNetworks();
				expect(attached).toEqual(expect.arrayContaining([EDGE_NETWORK, netA, netB]));
			});

			it("keeps the proxy attached through every kind of rollout, including a failed one", async () => {
				const a = envX();
				const netA = scopeName(refOf(a));
				let sampling = true;
				const detached: string[] = [];
				const sampler = (async () => {
					while (sampling) {
						if (!(await proxyNetworks()).includes(netA)) detached.push(new Date().toISOString());
						await new Promise((r) => setTimeout(r, 100));
					}
				})();
				const next = (revision: string, strategy: string, extra: Record<string, unknown> = {}) =>
					track(
						desiredWorkload({
							name: "iso-a",
							environmentSlug: "envx",
							revisionId: revision,
							spec: {
								...domainSpec("iso-a.localhost"),
								strategy: {
									type: strategy,
									canaryPercent: 50,
									healthGateSec: 5,
									autoRollback: true,
								},
								...extra,
							},
						}),
					);
				for (const [revision, strategy] of [
					["rev_2", "rolling"],
					["rev_3", "bluegreen"],
					["rev_4", "canary"],
					["rev_5", "recreate"],
				] as const) {
					await runtime.apply(next(revision, strategy), hooks().hooks);
					expect(
						nameFrom(
							(
								await eventually(
									() => get("iso-a.localhost"),
									(r) => r.status === 200,
								)
							).body,
						),
					).toBe(revision);
				}
				await expect(
					runtime.apply(
						next("rev_bad", "bluegreen", { args: ["--definitely-not-a-flag"] }),
						hooks().hooks,
					),
				).rejects.toThrow(/Deployment of revision rev_bad failed/);
				sampling = false;
				await sampler;
				expect(detached).toEqual([]);
				expect(
					nameFrom(
						(
							await eventually(
								() => get("iso-a.localhost"),
								(r) => r.status === 200,
							)
						).body,
					),
				).toBe("rev_5");
			});

			it("re-attaches the proxy to the right environments after it is recreated", async () => {
				const netA = scopeName(refOf(envX()));
				const netB = scopeName(refOf(envY()));
				const before = (await docker.getContainer(EDGE_PROXY_CONTAINER).inspect()).Id;
				await runtime.prepare({
					httpPort: HTTP_PORT,
					httpsPort: HTTPS_PORT,
					acmeEmail: "ops@example.com",
				});
				const recreated = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
				expect(recreated.Id).not.toBe(before);
				expect(Object.keys(recreated.NetworkSettings.Networks)).toEqual(
					expect.arrayContaining([EDGE_NETWORK, netA, netB]),
				);
				expect(
					(
						await eventually(
							() => get("iso-a.localhost"),
							(r) => r.status === 200,
						)
					).status,
				).toBe(200);
				expect(
					(
						await eventually(
							() => get("iso-b.localhost"),
							(r) => r.status === 200,
						)
					).status,
				).toBe(200);
				await runtime.prepare({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT });
				expect(await proxyNetworks()).toEqual(expect.arrayContaining([EDGE_NETWORK, netA, netB]));
				expect(
					(
						await eventually(
							() => get("iso-b.localhost"),
							(r) => r.status === 200,
						)
					).status,
				).toBe(200);
			});

			it("drops stale attachments when the proxy is prepared again", async () => {
				// Simulate drift: a leftover attachment to a network with no public workload.
				const netB = scopeName(refOf(envY()));
				const extraNet = await docker.createNetwork({
					Name: "wcws-wcwstest-stale",
					Labels: { "wcws.io/managed": "true" },
					IPAM: { Config: [{ Subnet: "10.201.254.0/24" }] },
				});
				try {
					await docker
						.getNetwork("wcws-wcwstest-stale")
						.connect({ Container: EDGE_PROXY_CONTAINER });
					expect(await proxyNetworks()).toContain("wcws-wcwstest-stale");
					await runtime.prepare({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT });
					const attached = await proxyNetworks();
					expect(attached).not.toContain("wcws-wcwstest-stale");
					expect(attached).toContain(netB);
				} finally {
					await extraNet.remove().catch(() => undefined);
				}
			});

			it("stop detaches the proxy and restart re-attaches it", async () => {
				const b = envY();
				const netB = scopeName(refOf(b));
				await runtime.stop(refOf(b));
				expect(await proxyNetworks()).not.toContain(netB);
				await runtime.restart(refOf(b));
				expect(await proxyNetworks()).toContain(netB);
				expect(
					(
						await eventually(
							() => get("iso-b.localhost"),
							(r) => r.status === 200,
						)
					).status,
				).toBe(200);
			});

			it("detaches the proxy from an environment when its last public workload is removed", async () => {
				const a = envX();
				const b = envY();
				const netA = scopeName(refOf(a));
				const netB = scopeName(refOf(b));
				await runtime.remove(refOf(a), { purgeVolumes: true });
				const attached = await proxyNetworks();
				expect(attached).not.toContain(netA);
				expect(attached).toContain(netB);
				await expect(docker.getNetwork(netA).inspect()).rejects.toThrow();
				expect((await get("iso-a.localhost")).status).toBe(404);
				expect((await get("iso-b.localhost")).status).toBe(200);

				await runtime.remove(refOf(b), { purgeVolumes: true });
				expect(await proxyNetworks()).toEqual([EDGE_NETWORK]);
				await expect(docker.getNetwork(netB).inspect()).rejects.toThrow();
			});

			it("keeps the proxy attached while another public workload remains in the environment", async () => {
				const first = track(
					desiredWorkload({
						name: "pair-1",
						environmentSlug: "envz",
						spec: domainSpec("pair-1.localhost"),
					}),
				);
				const second = track(
					desiredWorkload({
						name: "pair-2",
						environmentSlug: "envz",
						spec: domainSpec("pair-2.localhost"),
					}),
				);
				const net = scopeName(refOf(first));
				await runtime.apply(first, hooks().hooks);
				await runtime.apply(second, hooks().hooks);
				await runtime.remove(refOf(first), { purgeVolumes: true });
				expect(await proxyNetworks()).toContain(net);
				expect(
					(
						await eventually(
							() => get("pair-2.localhost"),
							(r) => r.status === 200,
						)
					).status,
				).toBe(200);
				await runtime.remove(refOf(second), { purgeVolumes: true });
				expect(await proxyNetworks()).not.toContain(net);
			});
		});

		describe("security posture", () => {
			it("keeps every container unprivileged, capability-free and socket-free", async () => {
				const d = track(
					desiredWorkload({
						name: "sec",
						spec: {
							...domainSpec("sec.localhost"),
							volumes: [{ name: "v", mountPath: "/data", sizeGiB: 1 }],
							security: { readOnlyRootFilesystem: true },
						},
					}),
				);
				await runtime.apply(d, hooks().hooks);
				const ids = [
					...(await containersOf(refOf(d))).map((c) => c.Id),
					...(
						await docker.listContainers({ all: true, filters: { label: [`wcws.io/org=${ORG}`] } })
					).map((c) => c.Id),
				];
				const proxy = await docker.getContainer(EDGE_PROXY_CONTAINER).inspect();
				const inspected = [
					proxy,
					...(await Promise.all([...new Set(ids)].map((id) => docker.getContainer(id).inspect()))),
				];
				expect(inspected.length).toBeGreaterThan(2);

				for (const c of inspected) {
					const isProxy = c.Name === `/${EDGE_PROXY_CONTAINER}`;
					expect(c.HostConfig.Privileged).toBe(false);
					expect(c.HostConfig.CapDrop).toEqual(["ALL"]);
					expect(c.HostConfig.SecurityOpt).toContain("no-new-privileges:true");
					expect(c.HostConfig.PidMode).toBe("");
					expect(c.HostConfig.NetworkMode).not.toBe("host");
					expect(c.HostConfig.Memory).toBeGreaterThan(0);
					expect(c.HostConfig.PidsLimit).toBeGreaterThan(0);
					expect(c.HostConfig.Binds ?? []).toEqual([]);
					for (const m of c.Mounts) {
						expect(m.Source).not.toContain("docker.sock");
						expect(m.Destination).not.toContain("docker.sock");
						if (m.Type === "bind") {
							expect(isProxy).toBe(true);
							expect(m.RW).toBe(false);
							expect(m.Destination).toBe("/etc/traefik/dynamic");
						}
					}
					if (isProxy) {
						expect(c.Config.User).toBe("65532:65532");
						expect(c.HostConfig.CapAdd).toEqual(["NET_BIND_SERVICE"]);
						expect(c.HostConfig.ReadonlyRootfs).toBe(true);
					} else {
						expect(c.Config.User).toMatch(/^[1-9]\d*:[1-9]\d*$/);
						expect(c.Config.Image).not.toBe("");
					}
				}
				const workload = inspected.find(
					(c) => c.Config.Labels["wcws.io/workload-id"] === d.workloadId,
				);
				expect(workload?.HostConfig.ReadonlyRootfs).toBe(true);
				expect(workload?.Mounts.every((m) => m.Type === "volume")).toBe(true);
				expect(workload?.HostConfig.PortBindings ?? {}).toEqual({});
				// Workloads share no network with other environments; only the proxy joins theirs.
				expect(Object.keys(workload?.NetworkSettings.Networks ?? {})).toEqual([
					scopeName(refOf(d)),
				]);
				expect(Object.keys(proxy.NetworkSettings.Networks)).toContain(scopeName(refOf(d)));
				const edge = await docker.getNetwork(EDGE_NETWORK).inspect();
				expect(Object.values(edge.Containers ?? {}).map((c: { Name: string }) => c.Name)).toEqual([
					EDGE_PROXY_CONTAINER,
				]);
			});

			it("leaves no helper containers behind", async () => {
				const jobs = await docker.listContainers({
					all: true,
					filters: { label: ["wcws.io/component=job"] },
				});
				expect(jobs).toHaveLength(0);
			});

			it("never leaves files in the dynamic directory other than workload yaml", async () => {
				for (const f of await readdir(join(dataDir, "traefik", "dynamic")))
					expect(f).toMatch(/\.yml$/);
				expect((await stat(join(dataDir, "traefik", "dynamic"))).isDirectory()).toBe(true);
			});
		});
	},
);
