import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Docker from "dockerode";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { waitUntil } from "./helpers/fixtures";
import { FakeGateway } from "./helpers/gateway";

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tsx = process.execPath;
const main = join(root, "apps", "agent", "test", "helpers", "launch.mjs");

async function dockerAvailable(): Promise<boolean> {
	try {
		await new Docker().ping();
		return true;
	} catch {
		return false;
	}
}
const available = await dockerAvailable();

const kubeconfig = join(root, "data", "kind", "kubeconfig");
const kubeContext = "kind-wcws-dev";

/** Read-only probe of the dev kind cluster; the test is skipped when it is not up. */
async function kindAvailable(): Promise<boolean> {
	try {
		await run("kubectl", ["version", "--request-timeout=5s", "--context", kubeContext], {
			env: { ...process.env, KUBECONFIG: kubeconfig },
		});
		return true;
	} catch {
		return false;
	}
}
const kindUp = await kindAvailable();

let dataDir: string;
let gateway: FakeGateway;
let child: ChildProcess | undefined;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-proc-"));
	gateway = await FakeGateway.start();
});

afterEach(async () => {
	child?.kill("SIGKILL");
	child = undefined;
	await gateway.close();
	await rm(dataDir, { recursive: true, force: true });
});

describe.skipIf(!available)("the real wcws-agent process (needs a Docker engine)", () => {
	it("enrolls, runs, connects with mTLS and shuts down cleanly on SIGTERM", async () => {
		const enrolled = await run(tsx, [
			main,
			"enroll",
			"--token",
			gateway.joinToken(),
			"--runtime",
			"docker",
			"--data-dir",
			dataDir,
		]);
		expect(enrolled.stdout).toMatch(/Enrolled as nod_/);
		expect(await readdir(join(dataDir, "agent"))).toContain("client.key");

		child = spawn(tsx, [main, "run", "--data-dir", dataDir], { stdio: ["ignore", "pipe", "pipe"] });
		const exited = new Promise<number | null>((resolveExit) =>
			child?.once("exit", (code) => resolveExit(code)),
		);

		const hello = await gateway.waitFor("hello", () => true, 60_000);
		expect(hello.agentId).toBe(gateway.lastAgentId);
		expect(hello.runtime).toBe("docker");
		expect(hello.info.os).not.toBe("");
		expect(gateway.clientAgentIds).toEqual([gateway.lastAgentId]);

		const status = await run(tsx, [main, "status", "--data-dir", dataDir]);
		expect(status.stdout).toMatch(/process {6}running \(pid \d+\), connected/);

		// A signed command reaches the real Docker runtime through the real process.
		const command = gateway.sendCommand({ kind: "node.inspect" });
		const result = await gateway.waitFor("result", (r) => r.commandId === command.id);
		expect(result).toMatchObject({ ok: true, data: { runtimeVersion: expect.any(String) } });

		child.kill("SIGTERM");
		expect(await exited).toBe(0);
		await waitUntil(() => !gateway.connected, "the socket to close");
	}, 150_000);

	it("does not spend the join token when the engine is unreachable", async () => {
		const failure = await run(
			tsx,
			[
				main,
				"enroll",
				"--token",
				gateway.joinToken(),
				"--runtime",
				"docker",
				"--data-dir",
				dataDir,
			],
			{
				env: { ...process.env, DOCKER_HOST: "unix:///nonexistent/docker.sock" },
			},
		).then(
			() => undefined,
			(e: { code?: number; stderr?: string }) => e,
		);
		expect(failure?.code).toBe(1);
		expect(failure?.stderr).toMatch(/docker runtime is not usable on this node/);
		expect(gateway.enrollRequests).toBe(0);
	}, 60_000);
});

describe.skipIf(!kindUp)("the real wcws-agent process on the dev kind cluster", () => {
	it("enrolls with a kubeconfig, connects, and answers node.inspect through the Kubernetes runtime", async () => {
		const enrolled = await run(tsx, [
			main,
			"enroll",
			"--token",
			gateway.joinToken(),
			"--runtime",
			"kubernetes",
			"--kubeconfig",
			kubeconfig,
			"--context",
			kubeContext,
			"--data-dir",
			dataDir,
		]);
		expect(enrolled.stdout).toMatch(/Enrolled as nod_/);

		child = spawn(tsx, [main, "run", "--data-dir", dataDir], { stdio: ["ignore", "pipe", "pipe"] });
		const exited = new Promise<number | null>((resolveExit) =>
			child?.once("exit", (code) => resolveExit(code)),
		);

		const hello = await gateway.waitFor("hello", () => true, 60_000);
		expect(hello.runtime).toBe("kubernetes");
		expect(hello.info.kubernetesVersion).toMatch(/^v?\d+\.\d+/);
		expect(hello.info.clusterName).toBeTruthy();

		const command = gateway.sendCommand({ kind: "node.inspect" });
		const result = await gateway.waitFor("result", (r) => r.commandId === command.id);
		expect(result.ok).toBe(true);
		await gateway.waitFor("heartbeat");

		child.kill("SIGTERM");
		expect(await exited).toBe(0);
	}, 150_000);
});
