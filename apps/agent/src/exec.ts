import type { Readable } from "node:stream";
import { scrubString } from "@wcws/logger";
import type { Runtime } from "@wcws/runtime";
import { AppError, EXEC_OUTPUT_MAX_BYTES, type ExecResult, type Op } from "@wcws/shared";
import type { Clock } from "./util";

export type ExecOp = Extract<Op, { kind: "workload.exec" }>;

export type ExecDeps = { runtime: Runtime; clock: Clock; signal: AbortSignal };

const TIMEOUT_EXIT_CODE = 124;
const STDERR_SEPARATOR = "--- stderr ---";

/** A UTF-8 continuation byte (10xxxxxx) never starts a character. */
function isContinuation(byte: number | undefined): boolean {
	return byte !== undefined && (byte & 0xc0) === 0x80;
}

/** Keeps the last `max` bytes, moving the cut forward to a character boundary. */
function tailBytes(buf: Buffer, max: number): { buf: Buffer; cut: boolean } {
	if (buf.length <= max) return { buf, cut: false };
	let start = buf.length - max;
	while (start < buf.length && isContinuation(buf[start])) start++;
	return { buf: buf.subarray(start), cut: true };
}

/** Memory-bounded "last N bytes of a stream". */
class TailBuffer {
	private tail: Buffer = Buffer.alloc(0);
	truncated = false;

	constructor(private readonly max: number) {}

	push(chunk: Buffer): void {
		const joined = this.tail.length === 0 ? chunk : Buffer.concat([this.tail, chunk]);
		const { buf, cut } = tailBytes(joined, this.max);
		// Copy so a large source chunk is not retained through the subarray.
		this.tail = cut ? Buffer.from(buf) : buf;
		if (cut) this.truncated = true;
	}

	text(): string {
		return this.tail.toString("utf8");
	}
}

/** Scrubs first (redaction can change the length), then caps, so the result never exceeds the cap. */
function finalise(
	text: string,
	alreadyTruncated: boolean,
): { outputTail: string; truncated: boolean } {
	const { buf, cut } = tailBytes(Buffer.from(scrubString(text), "utf8"), EXEC_OUTPUT_MAX_BYTES);
	return { outputTail: buf.toString("utf8"), truncated: alreadyTruncated || cut };
}

function compose(stdout: string, stderr: string): string {
	if (stderr.length === 0) return stdout;
	const gap = stdout.length === 0 || stdout.endsWith("\n") ? "" : "\n";
	return `${stdout}${gap}${STDERR_SEPARATOR}\n${stderr}`;
}

function streamDone(stream: Readable): Promise<void> {
	return new Promise((resolve) => {
		if (stream.destroyed || stream.readableEnded) return resolve();
		stream.once("end", resolve);
		stream.once("close", resolve);
		stream.once("error", () => resolve());
	});
}

/**
 * Runs one non-interactive command in a workload and returns the tail of its output.
 * The argv goes to the runtime untouched: it is never wrapped in a shell. The command, env and
 * output are never logged.
 */
export async function runExec(op: ExecOp, deps: ExecDeps): Promise<ExecResult> {
	const started = deps.clock.now();
	const exec = await deps.runtime.execStream(op.ref, op.command, {
		...(op.env ? { env: op.env } : {}),
	});
	const out = new TailBuffer(EXEC_OUTPUT_MAX_BYTES);
	exec.stdout.on("data", (chunk: Buffer | string) =>
		out.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk),
	);
	exec.stdout.on("error", () => undefined);
	const drained = streamDone(exec.stdout);

	type Settled =
		| { kind: "done"; exitCode: number; stderr: string }
		| { kind: "timeout" }
		| { kind: "abort" };

	let timer: NodeJS.Timeout | undefined;
	let onAbort: (() => void) | undefined;
	const interrupted = new Promise<Settled>((resolve) => {
		timer = setTimeout(() => resolve({ kind: "timeout" }), op.timeoutSec * 1000);
		if (deps.signal.aborted) return resolve({ kind: "abort" });
		onAbort = () => resolve({ kind: "abort" });
		deps.signal.addEventListener("abort", onAbort, { once: true });
	});
	const completed = (async (): Promise<Settled> => {
		const { exitCode, stderr } = await exec.wait();
		await drained;
		return { kind: "done", exitCode, stderr };
	})();
	// If the interruption wins, a later failure of wait() must not become an unhandled rejection.
	completed.catch(() => undefined);

	let settled: Settled;
	try {
		settled = await Promise.race([completed, interrupted]);
	} finally {
		clearTimeout(timer);
		if (onAbort) deps.signal.removeEventListener("abort", onAbort);
	}

	if (settled.kind === "abort") {
		exec.stdout.destroy();
		throw new AppError("INTERNAL", "The command was cancelled.");
	}
	const durationMs = Math.max(0, deps.clock.now() - started);
	if (settled.kind === "timeout") {
		// execStream has no kill: destroying stdout only stops us reading. The process may keep
		// running inside the container until it exits on its own.
		exec.stdout.destroy();
		const captured = out.text();
		const note = `[timed out after ${op.timeoutSec}s]`;
		const body = captured.length === 0 || captured.endsWith("\n") ? captured : `${captured}\n`;
		return {
			exitCode: TIMEOUT_EXIT_CODE,
			timedOut: true,
			durationMs,
			...finalise(`${body}${note}`, out.truncated),
		};
	}
	return {
		exitCode: settled.exitCode,
		timedOut: false,
		durationMs,
		...finalise(compose(out.text(), settled.stderr), out.truncated),
	};
}

/** Caps concurrent commands per workload and across the agent. */
export class ExecLimiter {
	private readonly perWorkloadCount = new Map<string, number>();
	private total = 0;

	constructor(
		private readonly limits: { perWorkload: number; total: number } = {
			perWorkload: 2,
			total: 8,
		},
	) {}

	/** Returns the release function; call it exactly once (extra calls are ignored). */
	acquire(workloadId: string): () => void {
		const current = this.perWorkloadCount.get(workloadId) ?? 0;
		if (current >= this.limits.perWorkload) {
			throw new AppError("RATE_LIMITED", "Too many commands are already running in this workload.");
		}
		if (this.total >= this.limits.total) {
			throw new AppError("RATE_LIMITED", "Too many commands are already running on this node.");
		}
		this.perWorkloadCount.set(workloadId, current + 1);
		this.total++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.total--;
			const left = (this.perWorkloadCount.get(workloadId) ?? 1) - 1;
			if (left <= 0) this.perWorkloadCount.delete(workloadId);
			else this.perWorkloadCount.set(workloadId, left);
		};
	}
}
