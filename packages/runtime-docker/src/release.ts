import { randomBytes } from "node:crypto";
import type { ReleaseHooks } from "@wcws/runtime";
import { AppError, type DesiredWorkload, type ReleaseResult } from "@wcws/shared";
import type Docker from "dockerode";
import { buildReleaseContainerOptions } from "./container-spec";
import { joinExtraNetworks } from "./deploy";
import { type Engine, errorMessage, throwIfAborted } from "./engine";
import { redactSecrets } from "./redact";
import { streamLogs } from "./streams";

/** Exit code of a command that was killed for running too long, as `timeout(1)` reports it. */
const TIMEOUT_EXIT_CODE = 124;
/** Output lines kept per release; the rest is counted and dropped so a runaway command cannot fill the log. */
const MAX_LINES = 20_000;
/** A line longer than this without a newline is cut here. */
const MAX_PENDING_CHARS = 64 * 1024;
/** How long the output may keep flowing after the container exited. */
const DRAIN_MS = 3000;
/** More lines than any release prints, so the stream starts at the first line of the container. */
const LOG_TAIL_ALL = 1_000_000;

/** Splits text that arrives in arbitrary pieces into lines, per channel, the way a terminal would show them. */
export class LineSplitter {
	private readonly pending = { stdout: "", stderr: "" };

	push(channel: "stdout" | "stderr", text: string): string[] {
		const parts = (this.pending[channel] + text).split("\n");
		this.pending[channel] = parts.pop() ?? "";
		const out = parts.map(visibleLine);
		if (this.pending[channel].length > MAX_PENDING_CHARS) {
			out.push(visibleLine(this.pending[channel]));
			this.pending[channel] = "";
		}
		return out.filter((line) => line.length > 0);
	}

	flush(): string[] {
		const rest = [this.pending.stdout, this.pending.stderr].map(visibleLine);
		this.pending.stdout = "";
		this.pending.stderr = "";
		return rest.filter((line) => line.length > 0);
	}
}

/** What a terminal ends up showing: a carriage return overwrites the line, so progress bars collapse to their last state. */
function visibleLine(raw: string): string {
	const parts = raw.replace(/\r+$/, "").split("\r");
	return parts[parts.length - 1] ?? "";
}

function killQuietly(container: { kill(): Promise<unknown> }): void {
	void container.kill().catch(() => undefined);
}

/**
 * Creates, runs and removes one release container. The command's output is passed to `onLog` line by line with the
 * workload's secret values removed. The container is removed in a `finally`, whatever the outcome. A timeout kills
 * it and yields a normal result with `timedOut`; an abort kills it and throws.
 */
export async function runReleaseContainer(
	engine: Engine,
	desired: DesiredWorkload,
	opts: { command: readonly string[]; timeoutSec: number } & ReleaseHooks,
): Promise<ReleaseResult> {
	throwIfAborted(opts.signal);
	const options = buildReleaseContainerOptions(
		desired,
		opts.command,
		`wcws-release-${randomBytes(5).toString("hex")}`,
	);
	return runJobContainer(engine, options, {
		timeoutSec: opts.timeoutSec,
		signal: opts.signal,
		onLog: opts.onLog,
		secretValues: Object.values(desired.secrets),
		what: "release",
		prepare: (containerId) =>
			joinExtraNetworks(engine.docker, containerId, options.name ?? containerId, desired.spec),
	});
}

export type JobContainerOptions = {
	timeoutSec: number;
	signal: AbortSignal;
	/** One line of output, with `secretValues` removed. */
	onLog(line: string): void;
	secretValues: string[];
	/** What the container is called in error messages ("release", "import"). */
	what: string;
	/** Runs once the container exists and before it starts (joining extra networks). */
	prepare?: (containerId: string) => Promise<void>;
	/** Sees every line of output before it is logged; true means the line was consumed and is not logged. */
	intercept?: (line: string) => boolean;
};

/**
 * Creates, starts, waits for and removes one short-lived container whose options the caller built. Output reaches
 * `onLog` line by line with the secret values removed. The container is removed in a `finally`, whatever the
 * outcome. A timeout kills it and yields a normal result with `timedOut`; an abort kills it and throws.
 */
export async function runJobContainer(
	engine: Engine,
	options: Docker.ContainerCreateOptions,
	opts: JobContainerOptions,
): Promise<ReleaseResult> {
	const started = Date.now();
	const { secretValues } = opts;
	let emitted = 0;
	let dropped = 0;
	const emit = (line: string): void => {
		if (opts.intercept?.(line)) return;
		if (emitted >= MAX_LINES) {
			dropped++;
			return;
		}
		emitted++;
		opts.onLog(redactSecrets(line, secretValues));
	};
	const fail = (what: string, err: unknown): AppError =>
		new AppError("RUNTIME_ERROR", `${what}: ${redactSecrets(errorMessage(err), secretValues)}`);

	throwIfAborted(opts.signal);
	const container = await engine.docker
		.createContainer(options)
		.catch((err: unknown) =>
			Promise.reject(fail(`The ${opts.what} container could not be created`, err)),
		);
	const logAbort = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const onAbort = () => killQuietly(container);
	try {
		await opts.prepare?.(container.id);
		await container.start().catch((err: unknown) => {
			throw fail(`The ${opts.what} container failed to start`, err);
		});
		let timedOut = false;
		timer = setTimeout(() => {
			timedOut = true;
			killQuietly(container);
		}, opts.timeoutSec * 1000);
		opts.signal.addEventListener("abort", onAbort, { once: true });
		if (opts.signal.aborted) onAbort();

		const splitter = new LineSplitter();
		const pump = (async () => {
			try {
				const chunks = streamLogs(engine.docker, [{ id: container.id }], {
					tail: LOG_TAIL_ALL,
					follow: true,
					signal: logAbort.signal,
				});
				for await (const chunk of chunks) {
					for (const line of splitter.push(chunk.channel, chunk.text)) emit(line);
				}
			} catch {
				// Output is best effort: the exit code decides the outcome, not the log stream.
			}
		})();

		const exit = (await container.wait()) as { StatusCode: number };
		throwIfAborted(opts.signal);
		const drained = Promise.withResolvers<void>();
		const drainTimer = setTimeout(drained.resolve, DRAIN_MS);
		await Promise.race([pump, drained.promise]);
		clearTimeout(drainTimer);
		logAbort.abort();
		for (const line of splitter.flush()) emit(line);
		if (dropped > 0) opts.onLog(`[${dropped} more lines of output were not kept]`);
		return {
			exitCode: timedOut ? TIMEOUT_EXIT_CODE : exit.StatusCode,
			timedOut,
			durationMs: Math.max(0, Date.now() - started),
		};
	} finally {
		clearTimeout(timer);
		opts.signal.removeEventListener("abort", onAbort);
		logAbort.abort();
		await engine.removeContainer(container.id);
	}
}
