import { setTimeout as sleep } from "node:timers/promises";
import { getLogger } from "@wcws/logger";
import type { Runtime } from "@wcws/runtime";
import { ACCESS_BATCH_MAX, type AccessRecord, parseTraefikAccessLine } from "@wcws/shared";
import type { Transport } from "./transport";
import { errorMessage } from "./util";

const log = getLogger("agent.access-log");

export type CollectorOptions = {
	/** Sustained records per second sent to the control plane; the rest is dropped and counted. */
	ratePerSecond: number;
	/** Records that may be sent in a burst above the sustained rate. */
	burst: number;
	/** Records waiting for the next flush; beyond this new records are dropped and counted. */
	maxBuffered: number;
	flushMs: number;
	/** First and longest wait before the stream is reopened after it ended or failed. */
	retryBaseMs: number;
	retryCapMs: number;
	now: () => number;
};

const DEFAULT_COLLECTOR_OPTIONS: CollectorOptions = {
	ratePerSecond: 200,
	burst: 1000,
	maxBuffered: 5000,
	flushMs: 2000,
	retryBaseMs: 2000,
	retryCapMs: 60_000,
	now: Date.now,
};

type Wait = (ms: number, signal: AbortSignal) => Promise<void>;

const wait: Wait = (ms, signal) =>
	sleep(ms, undefined, { signal, ref: false }).catch(() => undefined);

/**
 * Turns the runtime's edge proxy access log into batched `access.log` events. Lines are parsed with the shared
 * whitelist parser (no headers, no query string, truncated client address), rate limited with a token bucket, held
 * in a bounded buffer and sent best effort: a frame that cannot be sent (offline, backed-up socket) is dropped,
 * never queued, so a long outage cannot grow memory. Dropped records are reported in the next batch.
 */
export class AccessLogCollector {
	private readonly opts: CollectorOptions;
	private buffer: AccessRecord[] = [];
	private dropped = 0;
	private tokens: number;
	private refilledAt: number;
	private running: Promise<void> | null = null;

	constructor(
		private readonly deps: {
			runtime: Runtime;
			transport: Transport;
			signal: AbortSignal;
			wait?: Wait;
		},
		opts: Partial<CollectorOptions> = {},
	) {
		this.opts = { ...DEFAULT_COLLECTOR_OPTIONS, ...opts };
		this.tokens = this.opts.burst;
		this.refilledAt = this.opts.now();
	}

	/** Begin following the log. Resolves once `signal` aborts and the last batch was handed over. */
	start(): Promise<void> {
		this.running ??= this.run();
		return this.running;
	}

	/** Parse and admit one raw line; exported for the follow loop and for tests. */
	accept(line: string): void {
		const record = parseTraefikAccessLine(line);
		if (record === null) return;
		this.refill();
		if (this.tokens < 1 || this.buffer.length >= this.opts.maxBuffered) {
			this.dropped++;
			return;
		}
		this.tokens--;
		this.buffer.push(record);
		if (this.buffer.length >= ACCESS_BATCH_MAX) this.flush();
	}

	/** Send what is buffered, in batches the protocol allows. */
	flush(): void {
		while (this.buffer.length > 0 || this.dropped > 0) {
			const records = this.buffer.slice(0, ACCESS_BATCH_MAX);
			if (records.length === 0) {
				// Only a drop count is left; it rides along with the next batch.
				return;
			}
			this.buffer = this.buffer.slice(records.length);
			this.deps.transport.sendDroppable({
				type: "event",
				event: "access.log",
				records,
				dropped: this.dropped,
			});
			this.dropped = 0;
		}
	}

	private refill(): void {
		const now = this.opts.now();
		const elapsed = Math.max(0, now - this.refilledAt);
		this.refilledAt = now;
		this.tokens = Math.min(
			this.opts.burst,
			this.tokens + (elapsed / 1000) * this.opts.ratePerSecond,
		);
	}

	private async run(): Promise<void> {
		const { signal } = this.deps;
		const pause = this.deps.wait ?? wait;
		const timer = setInterval(() => this.flush(), this.opts.flushMs);
		timer.unref();
		let delay = this.opts.retryBaseMs;
		try {
			while (!signal.aborted) {
				const startedAt = this.opts.now();
				try {
					for await (const line of this.deps.runtime.accessLog({ signal })) this.accept(line);
				} catch (e) {
					if (signal.aborted) break;
					log.warn({ err: errorMessage(e) }, "the access log stream failed, retrying");
				}
				if (signal.aborted) break;
				// A stream that stayed up for a while was healthy; only quick failures back off further.
				delay =
					this.opts.now() - startedAt > this.opts.retryCapMs
						? this.opts.retryBaseMs
						: Math.min(this.opts.retryCapMs, delay * 2);
				await pause(delay, signal);
			}
		} finally {
			clearInterval(timer);
			this.flush();
		}
	}
}
