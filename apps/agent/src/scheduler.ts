import { AppError } from "@wcws/shared";

export type SchedulerLimits = {
	/** Heavy operations (applies, builds, backups) running at the same time. */
	maxConcurrent: number;
	/** Queued plus running operations; beyond this new work is refused. */
	maxPending: number;
};

/**
 * Runs operations with two guarantees: operations sharing a key run strictly one after
 * another in arrival order, and at most `maxConcurrent` heavy operations run at once.
 * Registration happens synchronously inside `run`, which is what makes arrival order reliable.
 */
export class Scheduler {
	private readonly tails = new Map<string, Promise<void>>();
	private readonly waiters: Array<() => void> = [];
	private pending = 0;
	private active = 0;

	constructor(private readonly limits: SchedulerLimits) {}

	run<T>(opts: { key: string | null; heavy: boolean }, fn: () => Promise<T>): Promise<T> {
		if (this.pending >= this.limits.maxPending) {
			return Promise.reject(
				new AppError("RATE_LIMITED", "Agent is busy, too many queued operations."),
			);
		}
		this.pending++;
		const execute = async (): Promise<T> => {
			try {
				if (opts.heavy) await this.acquireSlot();
				try {
					return await fn();
				} finally {
					if (opts.heavy) this.releaseSlot();
				}
			} finally {
				this.pending--;
			}
		};
		const { key } = opts;
		if (key === null) return execute();
		const previous = this.tails.get(key) ?? Promise.resolve();
		const result = previous.then(execute);
		const tail = result.then(
			() => undefined,
			() => undefined,
		);
		this.tails.set(key, tail);
		void tail.then(() => {
			if (this.tails.get(key) === tail) this.tails.delete(key);
		});
		return result;
	}

	stats(): { pending: number; active: number; keys: number } {
		return { pending: this.pending, active: this.active, keys: this.tails.size };
	}

	private acquireSlot(): Promise<void> {
		if (this.active < this.limits.maxConcurrent) {
			this.active++;
			return Promise.resolve();
		}
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	private releaseSlot(): void {
		const next = this.waiters.shift();
		if (next) next();
		else this.active--;
	}
}
