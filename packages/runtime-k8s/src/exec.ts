import { PassThrough, Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { Exec, type V1Status } from "@kubernetes/client-node";
import { WebSocketHandler } from "@kubernetes/client-node/dist/web-socket-handler.js";
import { type ExecSession, type ExecStream, type LogChunk, scopeName } from "@wcws/runtime";
import { ENV_KEY_RE, type WorkloadRef } from "@wcws/shared";
import { AsyncQueue } from "./asyncQueue";
import type { Ctx } from "./context";
import { APP_CONTAINER, workloadSelector } from "./names";
import { isPodReady, podName } from "./pods";
import { activeDeployment, listWorkloadDeployments } from "./status";

const STDERR_CAP = 64 * 1024;

type Socket = Awaited<ReturnType<Exec["exec"]>>;

/** client-node's default handler closes process.stdout when the server sends a close frame. Give it throwaway streams. */
function makeExec(ctx: Ctx): Exec {
	const handler = new WebSocketHandler(ctx.kc, undefined, {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
	});
	return new Exec(ctx.kc, handler);
}

async function pickPod(ctx: Ctx, ref: WorkloadRef): Promise<string> {
	const namespace = scopeName(ref);
	const deployments = await listWorkloadDeployments(ctx, ref);
	const active = await activeDeployment(ctx, ref, deployments);
	const selector = active?.spec?.selector?.matchLabels
		? Object.entries(active.spec.selector.matchLabels)
				.map(([k, v]) => `${k}=${v}`)
				.join(",")
		: workloadSelector(ref);
	const pods = (await ctx.api.list("Pod", { namespace, labelSelector: selector })).filter(
		(p) => !p.metadata?.deletionTimestamp,
	);
	const pod = pods.find(isPodReady) ?? pods.find((p) => p.status?.phase === "Running");
	if (!pod) throw new Error(`workload ${ref.name} has no running pod to run a command in`);
	return podName(pod);
}

/** A write stream that looks like a terminal to client-node, which then forwards size changes. */
class TerminalOutput extends PassThrough {
	columns: number;
	rows: number;
	constructor(columns: number, rows: number) {
		super();
		this.columns = columns;
		this.rows = rows;
	}
}

export async function openExec(
	ctx: Ctx,
	ref: WorkloadRef,
	command: string[],
	opts: { cols: number; rows: number },
): Promise<ExecSession> {
	const pod = await pickPod(ctx, ref);
	const output = new TerminalOutput(opts.cols, opts.rows);
	const stdin = new PassThrough();
	const queue = new AsyncQueue<LogChunk>();
	const decoder = new StringDecoder("utf8");
	output.on("data", (chunk: Buffer) => {
		const text = decoder.write(chunk);
		if (text) queue.push({ channel: "stdout", text });
	});
	output.on("end", () => {
		const rest = decoder.end();
		if (rest) queue.push({ channel: "stdout", text: rest });
		queue.end();
	});

	const ws = await makeExec(ctx).exec(
		scopeName(ref),
		pod,
		APP_CONTAINER,
		command,
		output,
		null,
		stdin,
		true,
		() => queue.end(),
	);
	ws.on("close", () => {
		output.end();
		queue.end();
	});
	ws.on("error", (e) => queue.fail(e instanceof Error ? e : new Error(String(e))));

	return {
		output: queue,
		write: (data) => {
			stdin.write(data);
		},
		resize: (cols, rows) => {
			output.columns = cols;
			output.rows = rows;
			output.emit("resize");
		},
		close: () => {
			stdin.end();
			ws.close();
		},
	};
}

function exitCodeOf(status: V1Status): number {
	if (status.status === "Success") return 0;
	const cause = status.details?.causes?.find((c) => c.reason === "ExitCode");
	const code = cause?.message ? Number.parseInt(cause.message, 10) : Number.NaN;
	if (Number.isNaN(code)) {
		throw new Error(status.message ?? "command failed to start in the container");
	}
	return code;
}

/** Forwards writes to a stream and pauses the websocket while the consumer is behind. */
function backpressured(target: PassThrough, ws: () => Socket | undefined): Writable {
	return new Writable({
		write(chunk: Buffer, _enc, cb) {
			if (target.write(chunk)) {
				cb();
				return;
			}
			ws()?.pause();
			target.once("drain", () => {
				ws()?.resume();
				cb();
			});
		},
		final(cb) {
			target.end();
			cb();
		},
	});
}

export async function openExecStream(
	ctx: Ctx,
	ref: WorkloadRef,
	command: string[],
	opts: { stdin?: Readable | Buffer; env?: Record<string, string> } = {},
): Promise<ExecStream> {
	const env = Object.entries(opts.env ?? {});
	for (const [key] of env) {
		if (!ENV_KEY_RE.test(key)) throw new Error(`invalid environment variable name: ${key}`);
	}
	// `env` is available in every common base image and avoids shell quoting entirely.
	const argv = env.length > 0 ? ["env", ...env.map(([k, v]) => `${k}=${v}`), ...command] : command;
	const pod = await pickPod(ctx, ref);

	const stdout = new PassThrough();
	let socket: Socket | undefined;
	const stderrChunks: Buffer[] = [];
	let stderrSize = 0;
	const stderr = new Writable({
		write(chunk: Buffer, _enc, cb) {
			if (stderrSize < STDERR_CAP) {
				stderrChunks.push(chunk);
				stderrSize += chunk.length;
			}
			cb();
		},
	});
	const stdinStream =
		opts.stdin === undefined
			? null
			: Buffer.isBuffer(opts.stdin)
				? Readable.from([opts.stdin])
				: opts.stdin;

	const result = Promise.withResolvers<{ exitCode: number; stderr: string }>();
	let settled = false;
	const settle = (fn: () => void) => {
		if (settled) return;
		settled = true;
		fn();
	};
	// Prevents an unhandled rejection when the caller only reads stdout and never calls wait().
	result.promise.catch(() => undefined);

	socket = await makeExec(ctx).exec(
		scopeName(ref),
		pod,
		APP_CONTAINER,
		argv,
		backpressured(stdout, () => socket),
		stderr,
		stdinStream,
		false,
		(status) =>
			settle(() => {
				try {
					result.resolve({
						exitCode: exitCodeOf(status),
						stderr: Buffer.concat(stderrChunks).toString("utf8"),
					});
				} catch (e) {
					stdout.destroy(e instanceof Error ? e : new Error(String(e)));
					result.reject(e);
				}
			}),
	);
	socket.on("close", () =>
		settle(() => {
			const e = new Error("connection to the pod closed before the command finished");
			stdout.destroy(e);
			result.reject(e);
		}),
	);
	socket.on("error", (e) =>
		settle(() => {
			stdout.destroy(e instanceof Error ? e : new Error(String(e)));
			result.reject(e);
		}),
	);

	return { stdout, wait: () => result.promise };
}
