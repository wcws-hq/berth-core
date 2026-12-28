const TICK_MS = 100;

export type LogPace = {
	/** Lines of one command sent per second, at most. */
	linesPerSecond: number;
	/** Lines that may wait to be sent. Beyond this the oldest waiting lines are left out. */
	maxQueued: number;
};

/**
 * A quarter of what the control plane reads from a node per second without slowing its connection down, so a few
 * chatty commands at once still fit, and ten seconds of that as backlog.
 */
const DEFAULT_LOG_PACE: LogPace = { linesPerSecond: 500, maxQueued: 5000 };

/**
 * Sends the output lines of one command at a pace the connection to the control plane carries. Every line is its own
 * frame, and a build or a database restore prints thousands of lines in a moment: sent as they come, they fill the
 * connection, and the command's result and the node's heartbeats wait behind them.
 *
 * Lines within the pace go out at once. The rest waits and follows at the pace. When more lines wait than fit, the
 * oldest waiting ones are left out and one line says how many: the start of the output and its end, where a failing
 * command says why, both arrive. `flush` sends what still waits, and must run before the command's result is sent.
 */
export class LogPacer {
	private queue: string[] = [];
	private head = 0;
	private leftOut = 0;
	private sentThisTick = 0;
	private timer: NodeJS.Timeout | undefined;
	private readonly perTick: number;

	constructor(
		private readonly emit: (line: string) => void,
		private readonly pace: LogPace = DEFAULT_LOG_PACE,
	) {
		this.perTick = Math.max(1, Math.floor((pace.linesPerSecond * TICK_MS) / 1000));
	}

	push(line: string): void {
		if (this.timer === undefined) {
			this.sentThisTick = 0;
			this.timer = setInterval(() => this.tick(), TICK_MS);
			this.timer.unref();
		}
		if (this.head === this.queue.length && this.sentThisTick < this.perTick) {
			this.sentThisTick++;
			this.emit(line);
			return;
		}
		this.queue.push(line);
		if (this.queue.length - this.head > this.pace.maxQueued) {
			this.head++;
			this.leftOut++;
			// Forget the lines already passed over, so the array does not grow with a long flood.
			if (this.head > this.pace.maxQueued) {
				this.queue = this.queue.slice(this.head);
				this.head = 0;
			}
		}
	}

	flush(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		this.drain(Number.POSITIVE_INFINITY);
	}

	private tick(): void {
		this.sentThisTick = 0;
		if (this.head === this.queue.length) {
			// Nothing waits: the next line starts a new interval.
			clearInterval(this.timer);
			this.timer = undefined;
			return;
		}
		this.drain(this.perTick);
	}

	private drain(limit: number): void {
		while (this.head < this.queue.length && this.sentThisTick < limit) {
			if (this.leftOut > 0) {
				this.emit(
					`[${this.leftOut} lines of output were left out here: the command printed faster than the connection carries]`,
				);
				this.leftOut = 0;
			}
			this.emit(this.queue[this.head++] as string);
			this.sentThisTick++;
		}
		if (this.head === this.queue.length) {
			this.queue = [];
			this.head = 0;
		}
	}
}
