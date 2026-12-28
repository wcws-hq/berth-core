import { scrubString } from "@wcws/logger";
import { AppError } from "@wcws/shared";

const MIN_SECRET_LENGTH = 4;

/**
 * Scrubber for free text that may echo credentials. `scrubString` handles
 * credential-shaped patterns; the literal secrets known to this build are
 * replaced on top of that because tokens have no recognisable shape.
 * `always` are values that are redacted whatever their length (build-time secrets): a short secret
 * is still a secret, and the build knows exactly which strings those are.
 */
export function makeScrubber(
	secrets: readonly (string | undefined)[],
	always: readonly string[] = [],
): (input: string) => string {
	const literals = [
		...new Set([
			...secrets.filter((s): s is string => s !== undefined && s.length >= MIN_SECRET_LENGTH),
			...always.filter((s) => s.length > 0),
		]),
	].sort((a, b) => b.length - a.length);
	return (input) => {
		let out = scrubString(input);
		for (const lit of literals) out = out.split(lit).join("[redacted]");
		return out;
	};
}

/**
 * Turns arbitrary output chunks into scrubbed, bounded log lines. Carriage
 * returns (progress bars) collapse to the final state of the line.
 */
export class LogSink {
	private pending = "";
	private bytes = 0;
	private truncated = false;

	constructor(
		private readonly emit: (line: string) => void,
		readonly scrub: (input: string) => string,
		private readonly maxBytes: number,
		private readonly maxLineChars: number,
	) {}

	write(text: string): void {
		const parts = (this.pending + text).split("\n");
		this.pending = parts.pop() ?? "";
		for (const part of parts) this.line(part);
		if (this.pending.length > this.maxLineChars * 4) {
			this.line(this.pending);
			this.pending = "";
		}
	}

	/** Emit a single complete line (no splitting). */
	line(raw: string): void {
		const last = raw
			.split("\r")
			.filter((s) => s.trim() !== "")
			.pop();
		if (last === undefined) return;
		if (this.bytes >= this.maxBytes) {
			if (!this.truncated) {
				this.truncated = true;
				this.emit("[log output truncated: size limit reached]");
			}
			return;
		}
		let text = this.scrub(last);
		if (text.length > this.maxLineChars)
			text = `${text.slice(0, this.maxLineChars)} [line truncated]`;
		this.bytes += text.length + 1;
		this.emit(text);
	}

	flush(): void {
		if (this.pending !== "") this.line(this.pending);
		this.pending = "";
	}
}

/** Incremental parser for the Docker engine's newline-delimited JSON progress streams. */
export async function* jsonLines(stream: AsyncIterable<Buffer | string>): AsyncGenerator<unknown> {
	let buffer = "";
	const decoder = new TextDecoder();
	for await (const chunk of stream) {
		buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
		const parts = buffer.split("\n");
		buffer = parts.pop() ?? "";
		for (const part of parts) {
			const parsed = parseJsonLine(part);
			if (parsed !== undefined) yield parsed;
		}
	}
	const tail = parseJsonLine(buffer + decoder.decode());
	if (tail !== undefined) yield tail;
}

function parseJsonLine(line: string): unknown {
	const trimmed = line.trim();
	if (trimmed === "") return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		// Not JSON (some proxies and older daemons interleave plain text): surface as a stream line.
		return { stream: `${trimmed}\n` };
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rejects as soon as the signal aborts, without waiting for `promise`. */
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	const { promise: aborted, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export type Deadline = { signal: AbortSignal; classify(error: unknown): AppError };

/**
 * Combines caller cancellation with a wall-clock limit. `classify` converts
 * whatever an aborted operation threw into a stable, user-safe AppError.
 */
export function withDeadline(
	parent: AbortSignal | undefined,
	timeoutSec: number,
	what: string,
): Deadline {
	const timeout = AbortSignal.timeout(timeoutSec * 1000);
	const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
	return {
		signal,
		classify(error) {
			if (parent?.aborted) return new AppError("RUNTIME_ERROR", `${what} cancelled`);
			if (timeout.aborted)
				return new AppError("AGENT_TIMEOUT", `${what} exceeded the ${timeoutSec}s time limit`);
			if (error instanceof AppError) return error;
			const detail = error instanceof Error ? error.message : String(error);
			return new AppError("RUNTIME_ERROR", `${what} failed`, { cause: detail });
		},
	};
}

/** Resolves after `ms` or as soon as `signal` aborts; never keeps the process alive. */
export function sleepUnref(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(done, ms);
	timer.unref();
	signal.addEventListener("abort", done, { once: true });
	function done() {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	}
	return promise;
}
