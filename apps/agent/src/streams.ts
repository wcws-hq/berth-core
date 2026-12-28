import { getLogger } from "@wcws/logger";
import type { ExecSession, LogChunk } from "@wcws/runtime";
import { AppError } from "@wcws/shared";
import { type Clock, errorMessage } from "./util";

const log = getLogger("agent.streams");

export type StreamLimits = {
	/** Open streams (logs plus exec) across the whole agent. */
	maxStreams: number;
	/** Closed when nothing moved in either direction for this long. */
	idleTimeoutMs: number;
	/** Outbound bytes after which a stream is ended. */
	maxBytes: number;
};

export type StreamKind = "logs" | "exec";

export type StreamStats = {
	streamId: string;
	kind: StreamKind;
	bytesOut: number;
	bytesIn: number;
	seq: number;
	lastActivity: number;
};

export type StreamEmitter = {
	data(streamId: string, seq: number, channel: LogChunk["channel"], data: string): Promise<void>;
	end(streamId: string, reason: string): void;
};

const MAX_DATA_CHARS = 512 * 1024;

export class OpenStream {
	bytesOut = 0;
	bytesIn = 0;
	seq = 0;
	lastActivity: number;
	ended = false;
	private timer: NodeJS.Timeout | undefined;

	/** Set once the engine has opened the exec session; absent for log streams. */
	session: ExecSession | undefined;

	constructor(
		readonly id: string,
		readonly kind: StreamKind,
		readonly abort: AbortController,
		now: number,
	) {
		this.lastActivity = now;
	}

	armIdle(ms: number, onIdle: () => void): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(onIdle, ms);
		this.timer.unref();
	}

	clearIdle(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}
}

/** Streams opened by signed commands, addressed by the control plane's stream id. */
export class StreamTable {
	private readonly streams = new Map<string, OpenStream>();

	constructor(
		private readonly limits: StreamLimits,
		private readonly clock: Clock,
		private readonly emitter: StreamEmitter,
	) {}

	get size(): number {
		return this.streams.size;
	}

	stats(): StreamStats[] {
		return [...this.streams.values()].map((s) => ({
			streamId: s.id,
			kind: s.kind,
			bytesOut: s.bytesOut,
			bytesIn: s.bytesIn,
			seq: s.seq,
			lastActivity: s.lastActivity,
		}));
	}

	/** Reserve a slot. Call `discard` if opening the underlying source then fails. */
	register(id: string, kind: StreamKind, abort: AbortController): OpenStream {
		if (this.streams.has(id))
			throw new AppError("CONFLICT", "A stream with this id is already open.");
		if (this.streams.size >= this.limits.maxStreams) {
			throw new AppError("RATE_LIMITED", "Too many open streams on this agent.");
		}
		const stream = new OpenStream(id, kind, abort, this.clock.now());
		this.streams.set(id, stream);
		stream.armIdle(this.limits.idleTimeoutMs, () => this.close(id, "idle timeout"));
		return stream;
	}

	/** Forget a stream that never started. Sends no end event: the caller reports the failure. */
	discard(streamId: string): void {
		const stream = this.streams.get(streamId);
		if (!stream) return;
		stream.ended = true;
		stream.clearIdle();
		stream.abort.abort();
		this.streams.delete(streamId);
	}

	/** Forward output to the control plane until the source ends, errors, or the stream is closed. */
	async pump(stream: OpenStream, output: AsyncIterable<LogChunk>): Promise<void> {
		let reason = "completed";
		try {
			for await (const chunk of output) {
				if (stream.ended) break;
				for (let i = 0; i < chunk.text.length; i += MAX_DATA_CHARS) {
					const piece = chunk.text.slice(i, i + MAX_DATA_CHARS);
					stream.bytesOut += Buffer.byteLength(piece);
					stream.lastActivity = this.clock.now();
					stream.armIdle(this.limits.idleTimeoutMs, () => this.close(stream.id, "idle timeout"));
					await this.emitter.data(stream.id, stream.seq++, chunk.channel, piece);
					if (stream.bytesOut >= this.limits.maxBytes) {
						this.close(stream.id, "byte limit reached");
						break;
					}
				}
			}
		} catch (e) {
			if (!stream.ended) {
				reason = "error";
				log.warn({ streamId: stream.id, err: errorMessage(e) }, "stream source failed");
			}
		}
		this.close(stream.id, reason);
	}

	input(streamId: string, data: string): void {
		const stream = this.streams.get(streamId);
		if (!stream?.session) {
			log.debug({ streamId }, "dropping input for unknown or non-interactive stream");
			return;
		}
		stream.bytesIn += Buffer.byteLength(data);
		stream.lastActivity = this.clock.now();
		stream.armIdle(this.limits.idleTimeoutMs, () => this.close(stream.id, "idle timeout"));
		try {
			stream.session.write(data);
		} catch (e) {
			log.warn({ streamId, err: errorMessage(e) }, "writing to exec session failed");
			this.close(streamId, "error");
		}
	}

	resize(streamId: string, cols: number, rows: number): void {
		const stream = this.streams.get(streamId);
		if (!stream?.session) return;
		stream.lastActivity = this.clock.now();
		try {
			stream.session.resize(clamp(cols, 10, 500), clamp(rows, 5, 200));
		} catch (e) {
			log.warn({ streamId, err: errorMessage(e) }, "resizing exec session failed");
		}
	}

	/** Idempotent. Returns whether a stream was actually open. */
	close(streamId: string, reason: string): boolean {
		const stream = this.streams.get(streamId);
		if (!stream || stream.ended) return false;
		stream.ended = true;
		stream.clearIdle();
		this.streams.delete(streamId);
		stream.abort.abort();
		try {
			stream.session?.close();
		} catch (e) {
			log.debug({ streamId, err: errorMessage(e) }, "closing exec session failed");
		}
		this.emitter.end(streamId, reason);
		return true;
	}

	closeAll(reason: string): void {
		for (const id of [...this.streams.keys()]) this.close(id, reason);
	}
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}
