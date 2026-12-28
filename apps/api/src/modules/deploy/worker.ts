import { getLogger } from "@wcws/logger";
import type { CanaryState } from "@wcws/shared";
import { CancelledError, ShutdownError } from "./abort";
import { type PipelineDeps, runDeployment } from "./pipeline";
import { type Claimed, claimNext, failInterrupted, findResumableCanaries } from "./queue";

const log = getLogger("deploy.worker");

export type WorkerOptions = {
	/** How often the queue is polled when nothing wakes the worker. */
	pollMs: number;
	/** Deployments of different services that may run at once. */
	maxConcurrent: number;
};

export const DEFAULT_WORKER_OPTIONS: WorkerOptions = { pollMs: 1000, maxConcurrent: 4 };

const STOP_GRACE_MS = 10_000;

/**
 * Executes queued deployments. The queue is the `deployment` table: each tick claims runnable rows
 * (see `claimNext`) until the concurrency limit is reached. A claimed deployment runs in this process
 * with its own abort controller so it can be cancelled.
 */
export class DeployWorker {
	private readonly running = new Map<string, AbortController>();
	private readonly tasks = new Set<Promise<void>>();
	private timer: NodeJS.Timeout | null = null;
	private ticking = false;
	private again = false;
	private stopped = true;

	constructor(
		private readonly deps: PipelineDeps,
		private readonly options: WorkerOptions,
	) {}

	/** Fail what a previous process left running (except stepped canaries, which resume), then start polling. */
	async start(): Promise<void> {
		this.stopped = false;
		const resumable = await findResumableCanaries(this.deps.db);
		const failed = await failInterrupted(
			this.deps.db,
			"Interrupted: the control plane restarted while this deployment was running. The node may or may not have finished the rollout; check the service status and deploy again.",
			new Set(resumable.map((r) => r.claimed.row.id)),
		);
		if (failed > 0) log.warn({ failed }, "marked deployments interrupted by a restart as failed");
		for (const { claimed, state } of resumable) this.launch(claimed, state);
		this.timer = setInterval(() => this.kick(), this.options.pollMs);
		this.timer.unref();
		this.kick();
	}

	/** Runs one deployment in this process with its own abort controller, so it can be cancelled. */
	private launch(claimed: Claimed, resume?: CanaryState): void {
		const controller = new AbortController();
		this.running.set(claimed.row.id, controller);
		const task = runDeployment(this.deps, claimed, controller.signal, resume)
			.catch((err: unknown) =>
				log.error({ err, deploymentId: claimed.row.id }, "deployment runner failed"),
			)
			.finally(() => {
				this.running.delete(claimed.row.id);
				this.tasks.delete(task);
				this.kick();
			});
		this.tasks.add(task);
	}

	/** Look at the queue now (a deployment was just queued). */
	kick(): void {
		if (this.stopped) return;
		if (this.ticking) {
			this.again = true;
			return;
		}
		this.ticking = true;
		void this.tick().finally(() => {
			this.ticking = false;
			if (this.again) {
				this.again = false;
				this.kick();
			}
		});
	}

	isRunning(): boolean {
		return !this.stopped;
	}

	/** Abort a deployment this process is running. False when it is not running here. */
	abort(deploymentId: string): boolean {
		const controller = this.running.get(deploymentId);
		if (!controller) return false;
		controller.abort(new CancelledError());
		return true;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		clearInterval(this.timer ?? undefined);
		this.timer = null;
		for (const controller of this.running.values()) controller.abort(new ShutdownError());
		const done = Promise.allSettled([...this.tasks]);
		const grace = Promise.withResolvers<void>();
		const timer = setTimeout(grace.resolve, STOP_GRACE_MS);
		await Promise.race([done, grace.promise]);
		clearTimeout(timer);
	}

	private async tick(): Promise<void> {
		try {
			while (!this.stopped && this.running.size < this.options.maxConcurrent) {
				const claimed = await claimNext(this.deps.db);
				if (claimed === null || claimed === "blocked") return;
				this.launch(claimed);
			}
		} catch (err) {
			log.error({ err }, "could not claim a deployment");
		}
	}
}
