import { PassThrough, Readable } from "node:stream";
import type { ExecStream } from "@wcws/runtime";
import {
	AGENT_CAPABILITIES,
	AppError,
	EXEC_OUTPUT_MAX_BYTES,
	ExecResultSchema,
} from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecLimiter, type ExecOp, runExec } from "../src/exec";
import { FakeRuntime } from "./helpers/fake-runtime";
import { deferred, ref, waitUntil } from "./helpers/fixtures";
import { Harness } from "./helpers/harness";

const clock = { now: () => Date.now() };

function op(over: Partial<ExecOp> = {}): ExecOp {
	return { kind: "workload.exec", ref: ref(), command: ["echo", "hi"], timeoutSec: 5, ...over };
}

function finished(stdout: string | Buffer, exitCode = 0, stderr = ""): Promise<ExecStream> {
	return Promise.resolve({
		stdout: Readable.from([typeof stdout === "string" ? Buffer.from(stdout) : stdout]),
		wait: async () => ({ exitCode, stderr }),
	});
}

let runtime: FakeRuntime;
let controller: AbortController;

beforeEach(() => {
	runtime = new FakeRuntime();
	controller = new AbortController();
});

afterEach(() => controller.abort());

function run(o: ExecOp) {
	return runExec(o, { runtime, clock, signal: controller.signal });
}

describe("runExec", () => {
	it("passes exit codes through", async () => {
		runtime.execStreamImpl = () => finished("ok\n", 0);
		expect(await run(op())).toMatchObject({
			exitCode: 0,
			outputTail: "ok\n",
			truncated: false,
			timedOut: false,
		});
		runtime.execStreamImpl = () => finished("", 3);
		expect(await run(op())).toMatchObject({ exitCode: 3, outputTail: "" });
	});

	it("passes argv and env untouched, without a shell", async () => {
		runtime.execStreamImpl = () => finished("");
		await run(op({ command: ["ls", "-la", "a b;c"], env: { FOO: "bar baz" } }));
		const call = runtime.callsTo("execStream")[0];
		expect(call?.args[1]).toEqual(["ls", "-la", "a b;c"]);
		expect(call?.args[2]).toEqual({ env: { FOO: "bar baz" } });
	});

	it("keeps only the tail of large output and flags truncation", async () => {
		const head = "H".repeat(100_000);
		const tail = "T".repeat(EXEC_OUTPUT_MAX_BYTES - 10);
		const chunks = [Buffer.from(head), Buffer.from(tail), Buffer.from("0123456789")];
		runtime.execStreamImpl = async () => ({
			stdout: Readable.from(chunks),
			wait: async () => ({ exitCode: 0, stderr: "" }),
		});
		const result = await run(op());
		expect(result.truncated).toBe(true);
		expect(Buffer.byteLength(result.outputTail)).toBeLessThanOrEqual(EXEC_OUTPUT_MAX_BYTES);
		expect(result.outputTail.endsWith("T0123456789")).toBe(true);
		expect(result.outputTail).not.toContain("H");
		expect(ExecResultSchema.safeParse(result).success).toBe(true);
	});

	it("cuts at a character boundary", async () => {
		// "é" is 2 bytes; the byte count is odd so the raw cut lands inside a character.
		const text = `x${"é".repeat(EXEC_OUTPUT_MAX_BYTES)}`;
		runtime.execStreamImpl = () => finished(text);
		const result = await run(op());
		expect(result.truncated).toBe(true);
		expect(result.outputTail).not.toContain("\uFFFD");
		expect(result.outputTail).toMatch(/^é+$/);
		expect(Buffer.byteLength(result.outputTail)).toBeLessThanOrEqual(EXEC_OUTPUT_MAX_BYTES);
	});

	it("appends stderr after a separator", async () => {
		runtime.execStreamImpl = () => finished("out\n", 1, "boom\n");
		const result = await run(op());
		expect(result.outputTail).toBe("out\n--- stderr ---\nboom\n");
		expect(result.exitCode).toBe(1);
	});

	it("scrubs secrets from stdout and stderr", async () => {
		runtime.execStreamImpl = () =>
			finished(
				"https://deploy:hunter2supersecret@git.example.com/a.git\n",
				0,
				"Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789\n",
			);
		const result = await run(op());
		expect(result.outputTail).not.toContain("hunter2supersecret");
		expect(result.outputTail).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
	});

	it("never exceeds the cap even after scrubbing", async () => {
		runtime.execStreamImpl = () => finished("Bearer abcdefghijklmnop\n".repeat(5000), 0, "e");
		const result = await run(op());
		expect(Buffer.byteLength(result.outputTail)).toBeLessThanOrEqual(EXEC_OUTPUT_MAX_BYTES);
	});

	it("returns exit code 124 on timeout without hanging", async () => {
		const stdout = new PassThrough();
		stdout.write("partial");
		runtime.execStreamImpl = async () => ({ stdout, wait: () => new Promise(() => undefined) });
		const result = await run(op({ timeoutSec: 1 }));
		expect(result).toMatchObject({ exitCode: 124, timedOut: true });
		expect(result.outputTail).toContain("partial");
		expect(result.outputTail.endsWith("[timed out after 1s]")).toBe(true);
		expect(stdout.destroyed).toBe(true);
	});

	it("propagates runtime errors", async () => {
		runtime.execStreamImpl = async () => {
			throw new AppError("CONFLICT", "The workload is not running.");
		};
		await expect(run(op())).rejects.toThrow(/not running/);
	});

	it("is cancelled by the abort signal", async () => {
		const stdout = new PassThrough();
		runtime.execStreamImpl = async () => ({ stdout, wait: () => new Promise(() => undefined) });
		const pending = run(op({ timeoutSec: 60 }));
		await waitUntil(() => runtime.callsTo("execStream").length === 1, "exec start");
		controller.abort();
		await expect(pending).rejects.toThrow(/cancelled/);
		expect(stdout.destroyed).toBe(true);
	});
});

describe("ExecLimiter", () => {
	it("limits per workload and in total", () => {
		const limiter = new ExecLimiter({ perWorkload: 2, total: 3 });
		const a1 = limiter.acquire("a");
		limiter.acquire("a");
		expect(() => limiter.acquire("a")).toThrow(/this workload/);
		limiter.acquire("b");
		expect(() => limiter.acquire("c")).toThrow(/node/);
		a1();
		a1();
		expect(() => limiter.acquire("a")).not.toThrow();
	});
});

describe("workload.exec through the dispatcher", () => {
	let h: Harness;

	beforeEach(async () => {
		h = await Harness.create();
	});

	afterEach(async () => {
		await h.dispose();
	});

	it("returns an ExecResult", async () => {
		h.runtime.execStreamImpl = () => finished("hello\n", 0);
		const result = await h.run({
			kind: "workload.exec",
			ref: ref(),
			command: ["echo", "hello"],
			timeoutSec: 5,
		});
		expect(result).toMatchObject({ ok: true, data: { exitCode: 0, outputTail: "hello\n" } });
	});

	it("refuses a third concurrent command on one workload but serves another", async () => {
		const gate = deferred();
		h.runtime.execStreamImpl = async () => ({
			stdout: Readable.from([]),
			wait: async () => {
				await gate.promise;
				return { exitCode: 0, stderr: "" };
			},
		});
		const exec = (workloadId: string) =>
			h.run({
				kind: "workload.exec",
				ref: ref("web", workloadId),
				command: ["sleep", "1"],
				timeoutSec: 5,
			});
		const first = exec("wl_a");
		const second = exec("wl_a");
		await waitUntil(() => h.runtime.callsTo("execStream").length === 2, "two running");
		const third = await exec("wl_a");
		expect(third).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
		const other = exec("wl_b");
		await waitUntil(() => h.runtime.callsTo("execStream").length === 3, "other workload runs");
		gate.resolve();
		expect(await first).toMatchObject({ ok: true });
		expect(await second).toMatchObject({ ok: true });
		expect(await other).toMatchObject({ ok: true });
	});

	it("answers FORBIDDEN without the exec capability", async () => {
		const restricted = await Harness.create({
			capabilities: AGENT_CAPABILITIES.filter((c) => c !== "exec"),
		});
		try {
			const result = await restricted.run({
				kind: "workload.exec",
				ref: ref(),
				command: ["id"],
				timeoutSec: 5,
			});
			expect(result).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
			expect(restricted.runtime.calls).toHaveLength(0);
		} finally {
			await restricted.dispose();
		}
	});

	it("turns a runtime error into an error result", async () => {
		h.runtime.execStreamImpl = async () => {
			throw new AppError("CONFLICT", "The workload is not running.");
		};
		const result = await h.run({
			kind: "workload.exec",
			ref: ref(),
			command: ["id"],
			timeoutSec: 5,
		});
		expect(result).toMatchObject({ ok: false });
	});
});
