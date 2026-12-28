import { type Duplex, PassThrough, type Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { ExecSession, ExecStream, LogChunk } from "@wcws/runtime";
import type Docker from "dockerode";
import { ChannelDecoder, FrameDemuxer, LinePrefixer } from "./demux";

export type LogTarget = {
	id: string /** Prefix for every line; used when several replicas are merged. */;
	label?: string;
};

const STDERR_CAP_BYTES = 64 * 1024;
const EXIT_POLL_MS = 100;
const EXIT_POLL_ATTEMPTS = 100;

/**
 * Merged, demultiplexed log stream of several containers. Ends when every container's stream
 * ended (or immediately after the tail when `follow` is false) or when `signal` aborts.
 */
export async function* streamLogs(
	docker: Docker,
	targets: LogTarget[],
	opts: {
		tail: number;
		follow: boolean;
		signal: AbortSignal;
		since?: number;
		timestamps?: boolean;
	},
): AsyncGenerator<LogChunk> {
	const queue: LogChunk[] = [];
	const open = new Set<Readable>();
	let wake: (() => void) | undefined;
	let active = targets.length;
	let failure: unknown;

	const pump = async (target: LogTarget) => {
		const demux = new FrameDemuxer();
		const decoder = new ChannelDecoder();
		const prefixer = target.label
			? new LinePrefixer(target.label, opts.timestamps === true)
			: undefined;
		const handle = (buf: Buffer) => {
			for (const frame of demux.push(buf)) {
				const text = decoder.decode(frame);
				if (text.length === 0) continue;
				queue.push({
					channel: frame.channel,
					text: prefixer ? prefixer.apply(frame.channel, text) : text,
				});
			}
			wake?.();
		};
		try {
			const container = docker.getContainer(target.id);
			const base = {
				stdout: true,
				stderr: true,
				tail: opts.tail,
				...(opts.since !== undefined ? { since: opts.since } : {}),
				...(opts.timestamps === true ? { timestamps: true } : {}),
			} as const;
			if (opts.follow) {
				const stream = (await container.logs({ ...base, follow: true })) as unknown as Readable;
				open.add(stream);
				if (opts.signal.aborted) stream.destroy();
				for await (const chunk of stream) handle(chunk as Buffer);
			} else {
				handle(await container.logs({ ...base, follow: false }));
			}
		} catch (err) {
			if (!opts.signal.aborted) failure ??= err;
		} finally {
			active--;
			wake?.();
		}
	};

	const onAbort = () => {
		for (const s of open) s.destroy();
		wake?.();
	};
	opts.signal.addEventListener("abort", onAbort, { once: true });
	for (const target of targets) void pump(target);
	try {
		for (;;) {
			const next = queue.shift();
			if (next) {
				yield next;
				continue;
			}
			if (failure) throw failure;
			if (active === 0 || opts.signal.aborted) return;
			await new Promise<void>((resolve) => {
				wake = resolve;
			});
		}
	} finally {
		opts.signal.removeEventListener("abort", onAbort);
		for (const s of open) s.destroy();
	}
}

/** Interactive TTY session inside a container. Output is merged stdout/stderr, as in a terminal. */
export async function openExecSession(
	docker: Docker,
	containerId: string,
	command: string[],
	size: { cols: number; rows: number },
): Promise<ExecSession> {
	const exec = await docker.getContainer(containerId).exec({
		Cmd: command,
		AttachStdin: true,
		AttachStdout: true,
		AttachStderr: true,
		Tty: true,
		Env: ["TERM=xterm-256color"],
	});
	const stream = (await exec.start({ hijack: true, stdin: true, Tty: true })) as unknown as Duplex;
	let closed = false;
	const resize = (cols: number, rows: number) => {
		void exec.resize({ w: cols, h: rows }).catch(() => undefined);
	};
	resize(size.cols, size.rows);

	async function* output(): AsyncGenerator<LogChunk> {
		const decoder = new StringDecoder("utf8");
		try {
			for await (const chunk of stream) {
				const text = decoder.write(chunk as Buffer);
				if (text.length > 0) yield { channel: "stdout", text };
			}
		} catch (err) {
			if (!closed) throw err;
		}
	}

	return {
		output: output(),
		write(data: string) {
			if (!closed && stream.writable) stream.write(data);
		},
		resize,
		close() {
			if (closed) return;
			closed = true;
			stream.end();
			stream.destroy();
		},
	};
}

async function exitCodeOf(exec: Docker.Exec): Promise<number> {
	for (let i = 0; i < EXIT_POLL_ATTEMPTS; i++) {
		const info = await exec.inspect();
		if (!info.Running) return info.ExitCode ?? -1;
		await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
	}
	throw new Error("The command did not report an exit code.");
}

/**
 * Non-TTY exec. Stdout is exposed as a stream with backpressure (so large dumps are not
 * buffered); stderr is collected, capped, and returned from `wait()` together with the exit code.
 * The caller must consume `stdout` or the process will eventually block on a full pipe.
 */
export async function openExecStream(
	docker: Docker,
	containerId: string,
	command: string[],
	opts: { stdin?: Readable | Buffer; env?: Record<string, string> } = {},
): Promise<ExecStream> {
	const hasStdin = opts.stdin !== undefined;
	const exec = await docker.getContainer(containerId).exec({
		Cmd: command,
		Env: Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`),
		AttachStdin: hasStdin,
		AttachStdout: true,
		AttachStderr: true,
		Tty: false,
	});
	const stream = (await exec.start({ hijack: true, stdin: hasStdin })) as unknown as Duplex;
	const stdout = new PassThrough();
	const demux = new FrameDemuxer();
	const stderrDecoder = new StringDecoder("utf8");
	let stderr = "";

	const finished = new Promise<void>((resolve, reject) => {
		stream.on("data", (chunk: Buffer) => {
			for (const frame of demux.push(chunk)) {
				if (frame.channel === "stdout") {
					if (stdout.destroyed) {
						stream.destroy();
						return;
					}
					if (!stdout.write(frame.data)) {
						stream.pause();
						stdout.once("drain", () => stream.resume());
					}
				} else if (stderr.length < STDERR_CAP_BYTES) {
					stderr += stderrDecoder.write(frame.data);
				}
			}
		});
		stream.once("end", resolve);
		stream.once("close", resolve);
		stream.once("error", reject);
	});

	const result = finished.then(
		async () => {
			stdout.end();
			return { exitCode: await exitCodeOf(exec), stderr: stderr.slice(0, STDERR_CAP_BYTES) };
		},
		(err: Error) => {
			stdout.destroy(err);
			throw err;
		},
	);
	// A caller that never calls wait() must not trigger an unhandled rejection.
	result.catch(() => undefined);

	if (Buffer.isBuffer(opts.stdin)) {
		stream.end(opts.stdin);
	} else if (opts.stdin) {
		opts.stdin.once("error", (err) => stream.destroy(err));
		opts.stdin.pipe(stream);
	}

	return { stdout, wait: () => result };
}
