import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliIo, runCli } from "../src/cli";
import { enroll } from "../src/enroll";
import { FakeGateway } from "./helpers/gateway";

let dataDir: string;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-cli-"));
});

afterEach(async () => {
	await rm(dataDir, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
	let out = "";
	let err = "";
	const io: CliIo = {
		out: (t) => {
			out += t;
		},
		err: (t) => {
			err += t;
		},
	};
	const code = await runCli(argv, io);
	return { code, out, err };
}

describe("wcws-agent CLI", () => {
	it("prints usage and succeeds for --help", async () => {
		const r = await cli("--help");
		expect(r.code).toBe(0);
		expect(r.out).toContain("wcws-agent enroll --token");
		expect(r.out).toContain("wcws-agent run");
		expect(r.out).toContain("wcws-agent status");
	});

	it("prints usage and fails with no command", async () => {
		const r = await cli();
		expect(r.code).toBe(2);
		expect(r.out).toContain("Usage:");
	});

	it.each([
		[["frobnicate"], /Unknown command: frobnicate/],
		[["run", "extra"], /Unexpected argument: extra/],
		[["status", "--nope"], /nope/],
		[["enroll"], /needs --token/],
		[
			["enroll", "--token", "x", "--runtime", "podman"],
			/--runtime must be one of: docker, kubernetes/,
		],
		[["enroll", "--token", "x", "--kubeconfig", "/tmp/k"], /only apply to --runtime kubernetes/],
		[
			["enroll", "--token", "x", "--runtime", "kubernetes", "--kubeconfig", "/definitely/not/here"],
			/No such kubeconfig/,
		],
	])("rejects %j as a usage error", async (argv, message) => {
		const r = await cli(...argv);
		expect(r.code).toBe(2);
		expect(r.err).toMatch(message);
	});

	it("fails enrollment with a readable message for a malformed token, without a stack trace", async () => {
		const r = await cli(
			"enroll",
			"--token",
			"wcws_join_v1.%%%",
			"--runtime",
			"docker",
			"--data-dir",
			dataDir,
		);
		expect(r.code).toBe(1);
		expect(r.err).toMatch(/Enrollment failed: The join token is malformed/);
		expect(r.err).not.toMatch(/\n\s+at /);
	});

	it("status reports a node that is not enrolled", async () => {
		const r = await cli("status", "--data-dir", dataDir);
		expect(r.code).toBe(1);
		expect(r.out).toMatch(/Not enrolled/);
	});

	it("run refuses to start without an identity", async () => {
		const r = await cli("run", "--data-dir", dataDir);
		expect(r.code).toBe(1);
		expect(r.err).toMatch(/wcws-agent enroll/);
	});

	it("status summarises an enrolled node", async () => {
		const gw = await FakeGateway.start();
		try {
			const result = await enroll({
				token: gw.joinToken(),
				dataDir,
				runtime: "kubernetes",
				kubeContext: "kind-wcws",
				enableBuild: true,
			});
			const r = await cli("status", "--data-dir", dataDir);
			expect(r.code).toBe(0);
			expect(r.out).toContain(`agent        ${result.agentId}`);
			expect(r.out).toContain("runtime      kubernetes (context kind-wcws)");
			expect(r.out).toContain("build        enabled");
			expect(r.out).toMatch(/certificate {2}\d+ days left/);
			expect(r.out).toContain("process      not running");
		} finally {
			await gw.close();
		}
	});
});
