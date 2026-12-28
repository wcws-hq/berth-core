import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_SUBPROTOCOL, HeartbeatSchema, HelloSchema, MAX_FRAME_BYTES } from "@wcws/shared";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_VERSION, readState } from "../src/config";
import { backoffDelay, connectUrl } from "../src/connection";
import { AgentEnv } from "./helpers/agent-env";
import { runningStatus } from "./helpers/fake-runtime";
import { deferred, ref, settle, waitUntil, workload } from "./helpers/fixtures";
import { createPki, FakeGateway } from "./helpers/gateway";

const envs: AgentEnv[] = [];

async function setup(opts: Parameters<typeof AgentEnv.create>[0] = {}): Promise<AgentEnv> {
	const env = await AgentEnv.create(opts);
	envs.push(env);
	return env;
}

afterEach(async () => {
	await Promise.all(envs.splice(0).map((e) => e.dispose()));
});

describe("connecting", () => {
	it("opens a mutual-TLS websocket with the agent subprotocol and sends hello first", async () => {
		const env = await setup();
		env.start();
		const hello = await env.gateway.waitFor("hello");

		expect(HelloSchema.parse(hello)).toMatchObject({
			protocol: 1,
			agentId: env.agentId,
			agentVersion: AGENT_VERSION,
			runtime: "docker",
			capabilities: [
				"deploy",
				"exec",
				"backup",
				"ingress",
				"probe",
				"imageCheck",
				"imageScan",
				"dumpImport",
			],
			info: {
				hostname: "fake-node",
				os: "linux",
				arch: "arm64",
				cpus: 4,
				memoryMiB: 8192,
				runtimeVersion: "fake-1.0",
			},
		});
		expect(env.gateway.clientAgentIds).toEqual([env.agentId]);
		expect(env.gateway.subprotocols).toEqual([AGENT_SUBPROTOCOL]);
		expect(env.gateway.received[0]?.message.type).toBe("hello");
	});

	it("advertises build and scan only when enrolled with --enable-build", async () => {
		const env = await setup({ enableBuild: true });
		env.start();
		const hello = await env.gateway.waitFor("hello");
		expect(hello.capabilities).toEqual([
			"deploy",
			"exec",
			"backup",
			"ingress",
			"probe",
			"build",
			"scan",
			"imageCheck",
			"imageScan",
			"dumpImport",
		]);
	});

	it("advertises imageCheck only when the runtime has a local image store to compare against", async () => {
		const env = await setup();
		// A Kubernetes driver has none: images live on whichever node a pod lands on.
		Object.defineProperty(env.runtime, "inspectImage", { value: undefined });
		env.start();
		const hello = await env.gateway.waitFor("hello");
		expect(hello.capabilities).not.toContain("imageCheck");
		expect(hello.capabilities).not.toContain("imageScan");
	});

	it("records connection state for the status command", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		await waitUntil(() => env.agent?.connected === true, "connected");
		await settle(30);
		expect(await readState(env.dataDir)).toMatchObject({ pid: process.pid, connected: true });
		await env.agent?.stop();
		expect(await readState(env.dataDir)).toMatchObject({ connected: false });
	});

	it("sends well-formed heartbeats with node and workload metrics", async () => {
		const env = await setup();
		env.runtime.metricsImpl = async () => [
			{ workloadId: "wl_web", cpuPercent: 12.5, memoryMiB: 128, netRxBytes: 10, netTxBytes: 20 },
			{ workloadId: "wl_odd", cpuPercent: Number.NaN, memoryMiB: -4, netRxBytes: 0, netTxBytes: 0 },
		];
		env.start();
		await env.gateway.waitFor("hello");
		await env.gateway.waitFor("heartbeat");
		await waitUntil(() => env.gateway.messagesOfType("heartbeat").length >= 3, "three heartbeats");

		const beat = HeartbeatSchema.parse(env.gateway.messagesOfType("heartbeat")[1]);
		expect(beat.node.memoryTotalMiB).toBeGreaterThan(0);
		expect(beat.node.memoryUsedMiB).toBeGreaterThanOrEqual(0);
		expect(beat.node.cpuPercent).toBeGreaterThanOrEqual(0);
		expect(beat.node.cpuPercent).toBeLessThanOrEqual(100);
		expect(beat.node.diskTotalGiB).toBeGreaterThan(0);
		expect(beat.workloads).toEqual([
			{ workloadId: "wl_web", cpuPercent: 12.5, memoryMiB: 128, netRxBytes: 10, netTxBytes: 20 },
			{ workloadId: "wl_odd", cpuPercent: 0, memoryMiB: 0, netRxBytes: 0, netTxBytes: 0 },
		]);
		expect(Math.abs(beat.ts - Date.now())).toBeLessThan(5_000);
		expect(env.gateway.received[1]?.message.type).toBe("heartbeat");
	});

	it("reports statuses for workloads it was asked to run, and still beats when the runtime is unhealthy", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.sendCommand({ kind: "workload.apply", workload: workload("web") });
		await env.gateway.waitFor("result");

		await env.gateway.waitFor("heartbeat", (b) => b.statuses.length === 1);
		expect(env.gateway.messagesOfType("heartbeat").at(-1)?.statuses[0]).toMatchObject({
			workloadId: "wl_web",
			phase: "running",
		});

		env.runtime.statusImpl = async () => {
			throw new Error("engine unreachable");
		};
		const before = env.gateway.messagesOfType("heartbeat").length;
		await waitUntil(
			() => env.gateway.messagesOfType("heartbeat").length >= before + 2,
			"heartbeats while unhealthy",
		);
		expect(env.gateway.messagesOfType("heartbeat").at(-1)?.statuses).toEqual([]);
	});

	it("persists tracked workloads so heartbeats keep covering them after a restart", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.sendCommand({ kind: "workload.apply", workload: workload("web") });
		await env.gateway.waitFor("result");
		await env.agent?.stop();
		await env.running;

		const saved = JSON.parse(await readFile(join(env.dataDir, "agent", "workloads.json"), "utf8"));
		expect(saved.workloads).toEqual([ref("web")]);
		expect(JSON.stringify(saved)).not.toContain("secrets");

		env.start();
		await env.gateway.waitFor(
			"heartbeat",
			(b) => b.statuses.length === 1 && env.gateway.received.some((r) => r.connection === 2),
		);
	});
});

describe("commands over the wire", () => {
	it("executes a valid signed command once and returns the result", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		const command = env.gateway.sendCommand({ kind: "workload.status", refs: [ref()] });
		const result = await env.gateway.waitFor("result", (r) => r.commandId === command.id);
		expect(result).toMatchObject({ ok: true, data: [{ workloadId: "wl_web", phase: "running" }] });

		// Replaying the identical frame must neither execute nor answer again.
		env.gateway.sendFrame(JSON.stringify({ type: "command", command }));
		await settle(150);
		expect(
			env.runtime
				.callsTo("status")
				.filter((c) => Array.isArray(c.args[0]) && c.args[0].length === 1),
		).toHaveLength(1);
		expect(env.gateway.messagesOfType("result")).toHaveLength(1);
	});

	it("drops tampered, expired and misaddressed commands without a reply", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		const op = { kind: "workload.stop", ref: ref() } as const;

		env.gateway.sendCommand(op, {
			mutate: (c) => ({ ...c, op: { kind: "workload.stop", ref: { ...ref(), name: "other" } } }),
		});
		env.gateway.sendCommand(op, { now: Date.now() - 10 * 60_000 });
		env.gateway.sendCommand(op, { agentId: "nod_notme" });
		await settle(200);

		expect(env.runtime.callsTo("stop")).toHaveLength(0);
		expect(env.gateway.messagesOfType("result")).toHaveLength(0);
		expect(env.agent?.connected).toBe(true);

		// The channel still works afterwards.
		const good = env.gateway.sendCommand(op);
		expect((await env.gateway.waitFor("result", (r) => r.commandId === good.id)).ok).toBe(true);
	});

	it("drops malformed frames and keeps the connection", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.sendFrame("{not json");
		env.gateway.sendFrame(
			JSON.stringify({ type: "command", command: { op: { kind: "workload.stop" } } }),
		);
		await settle(150);
		expect(env.gateway.messagesOfType("result")).toHaveLength(0);
		expect(env.gateway.connections).toBe(1);
		expect(env.agent?.connected).toBe(true);
	});

	it("rejects an oversized frame at the socket and reconnects without executing anything", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.sendFrame(`{"type":"command","pad":"${"x".repeat(MAX_FRAME_BYTES + 1024)}"}`);
		await waitUntil(
			() => env.gateway.connections === 2,
			"reconnect after the oversized frame",
			8_000,
		);
		expect(
			env.runtime.calls.filter(
				(c) => c.method !== "info" && c.method !== "metrics" && c.method !== "accessLog",
			),
		).toHaveLength(0);
		expect(env.gateway.messagesOfType("result")).toHaveLength(0);
	});

	it("serves log streams end to end", async () => {
		const env = await setup();
		env.runtime.logsImpl = () =>
			(async function* () {
				yield { channel: "stdout" as const, text: "line one\n" };
				yield { channel: "stderr" as const, text: "line two\n" };
			})();
		env.start();
		await env.gateway.waitFor("hello");
		const command = env.gateway.sendCommand({
			kind: "stream.logs",
			streamId: "str_1",
			ref: ref(),
			follow: false,
		});
		await env.gateway.waitFor("result", (r) => r.commandId === command.id);
		await env.gateway.waitFor("event", (e) => e.event === "stream.end");
		const events = env.gateway.messagesOfType("event");
		expect(
			events
				.filter((e) => e.event === "stream.data")
				.map((e) => e.event === "stream.data" && [e.seq, e.data]),
		).toEqual([
			[0, "line one\n"],
			[1, "line two\n"],
		]);
	});
});

describe("reconnecting", () => {
	it("reconnects after the connection drops and sends a fresh hello", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.dropConnections();
		await waitUntil(() => env.gateway.connections === 2, "second connection");
		await waitUntil(
			() => env.gateway.received.some((r) => r.connection === 2 && r.message.type === "hello"),
			"hello on the new connection",
		);

		const command = env.gateway.sendCommand({ kind: "node.inspect" });
		expect((await env.gateway.waitFor("result", (r) => r.commandId === command.id)).ok).toBe(true);
	});

	it("keeps retrying while the gateway is away and recovers when it returns", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		const { pki, port, signing, lastAgentId } = env.gateway;
		await env.gateway.close();
		await settle(300);
		expect(env.agent?.connected).toBe(false);

		// Same CA, port and signing key: what a restarted control plane looks like.
		const restarted = await FakeGateway.start({
			pki,
			port,
			signing,
			agentId: lastAgentId ?? undefined,
		});
		try {
			await restarted.waitFor("hello");
			const command = restarted.sendCommand({ kind: "node.inspect" });
			expect((await restarted.waitFor("result", (r) => r.commandId === command.id)).ok).toBe(true);
		} finally {
			await restarted.close();
		}
	});

	it("aborts streams and keeps applies running when the link drops", async () => {
		const env = await setup();
		let streamSignal: AbortSignal | undefined;
		env.runtime.logsImpl = (_ref, opts) => {
			streamSignal = opts.signal;
			return (async function* () {
				await new Promise((resolve) => opts.signal.addEventListener("abort", resolve));
			})();
		};
		const finished = deferred();
		env.runtime.applyImpl = async (d) => {
			await finished.promise;
			return runningStatus(d.workloadId);
		};
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.sendCommand({ kind: "stream.logs", streamId: "s1", ref: ref() });
		env.gateway.sendCommand({ kind: "workload.apply", workload: workload("web") });
		await waitUntil(
			() => streamSignal !== undefined && env.runtime.callsTo("apply").length === 1,
			"stream and apply to start",
		);

		env.gateway.dropConnections();
		await waitUntil(() => streamSignal?.aborted === true, "stream to abort");
		finished.resolve();

		// The apply finished while offline; its result is re-delivered on the next connection.
		await waitUntil(() => env.gateway.connections === 2, "reconnect");
		await env.gateway.waitFor(
			"result",
			(r) =>
				r.ok &&
				typeof r.data === "object" &&
				r.data !== null &&
				"phase" in r.data &&
				r.data.phase === "running",
		);
	});

	it("never trusts a gateway whose certificate is not signed by the pinned CA", async () => {
		const env = await setup();
		const impostor = await FakeGateway.start({ pki: await createPki("Impostor CA") });
		try {
			env.start({
				identity: {
					...env.identity,
					config: { ...env.identity.config, gatewayUrl: impostor.baseUrl },
				},
			});
			await settle(400);
			expect(impostor.connections).toBe(0);
			expect(impostor.received).toHaveLength(0);
			expect(env.agent?.connected).toBe(false);
		} finally {
			await impostor.close();
		}
	});
});

describe("shutdown", () => {
	it("aborts in-flight operations, closes the socket and resolves start()", async () => {
		const env = await setup();
		const aborted = deferred<boolean>();
		env.runtime.applyImpl = (_d, hooks) =>
			new Promise((_resolve, reject) => {
				hooks.signal.addEventListener("abort", () => {
					aborted.resolve(true);
					reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
				});
			});
		env.start();
		await env.gateway.waitFor("hello");
		env.gateway.sendCommand({ kind: "workload.apply", workload: workload("web") });
		await waitUntil(() => env.runtime.callsTo("apply").length === 1, "apply to start");

		await env.agent?.stop();
		expect(await aborted.promise).toBe(true);
		await env.running;
		expect(env.agent?.connected).toBe(false);
		await waitUntil(() => !env.gateway.connected, "socket to close");
	});

	it("is idempotent", async () => {
		const env = await setup();
		env.start();
		await env.gateway.waitFor("hello");
		await Promise.all([env.agent?.stop(), env.agent?.stop()]);
		await env.agent?.stop();
	});

	it("can be stopped while still connecting", async () => {
		const env = await setup();
		env.start();
		await env.agent?.stop();
		await env.running;
		expect(env.gateway.connections).toBeLessThanOrEqual(1);
	});
});

describe("backoffDelay", () => {
	const opts = { baseMs: 1_000, capMs: 60_000, stableMs: 30_000 };

	it("grows exponentially, with jitter between half and the full delay, up to the cap", () => {
		const lows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => backoffDelay(n, opts, () => 0));
		const highs = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => backoffDelay(n, opts, () => 1));
		expect(lows).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
		expect(highs).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
	});

	it("never exceeds the cap even for absurd attempt counts", () => {
		expect(backoffDelay(10_000, opts, () => 1)).toBe(60_000);
	});
});

describe("connectUrl", () => {
	it.each([
		["https://gw.example.com:4443", "wss://gw.example.com:4443/agent/connect"],
		["wss://gw.example.com/", "wss://gw.example.com/agent/connect"],
		["https://gw.example.com/base/", "wss://gw.example.com/base/agent/connect"],
		["https://127.0.0.1:4443?x=1#y", "wss://127.0.0.1:4443/agent/connect"],
	])("maps %s", (input, expected) => {
		expect(connectUrl(input)).toBe(expected);
	});

	it("refuses unencrypted gateways", () => {
		expect(() => connectUrl("http://gw.example.com")).toThrow(/https or wss/);
		expect(() => connectUrl("ws://gw.example.com")).toThrow(/https or wss/);
	});
});
