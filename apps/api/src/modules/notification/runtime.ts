import { getLogger } from "@wcws/logger";
import type { Deps } from "../../deps";
import { type NotifiableEvent, onPlatformEvent, type PlatformEvent } from "../../events";
import { NotificationDispatcher } from "./dispatcher";
import { ServiceHealthTracker, ThresholdMonitor, type ThresholdOptions } from "./monitors";
import { type GateTimers, NodeEventGate } from "./node-gate";
import { DeliveryWorker, type WorkerOptions } from "./worker";

const log = getLogger("notification");

export type NotificationOptions = {
	worker: Partial<WorkerOptions>;
	threshold: Partial<ThresholdOptions>;
	/** A node that comes back within this time never produces a notification. */
	offlineGraceMs: number;
	/** Replaces real timers for the offline grace period (tests). */
	gateTimers?: GateTimers;
	now: () => Date;
};

const DEFAULT_OPTIONS: NotificationOptions = {
	worker: {},
	threshold: {},
	offlineGraceMs: 60_000,
	now: () => new Date(),
};

/**
 * The notification pipeline of one API process: it listens on the platform event bus, routes events to rules,
 * queues deliveries and sends them with retries. Safe to run on several instances (deliveries are claimed with
 * row locks); each instance sees only the events published in its own process, which is where the sources live.
 */
export class NotificationRuntime {
	readonly worker: DeliveryWorker;
	readonly dispatcher: NotificationDispatcher;
	private readonly gate: NodeEventGate;
	private readonly thresholds: ThresholdMonitor;
	private readonly health: ServiceHealthTracker;
	private readonly inflight = new Set<Promise<void>>();
	private unsubscribe: (() => void) | undefined;

	constructor(
		deps: Pick<Deps, "db" | "keyring" | "config">,
		options: Partial<NotificationOptions> = {},
	) {
		const opts = { ...DEFAULT_OPTIONS, ...options };
		const { db } = deps;
		this.worker = new DeliveryWorker(
			{ db, keyring: deps.keyring },
			{ now: opts.now, ...opts.worker },
		);
		this.dispatcher = new NotificationDispatcher({
			db,
			baseUrl: deps.config.baseUrl,
			now: opts.now,
			// Only a running pipeline sends in the background; a runtime driven by hand (tests) ticks explicitly.
			onQueued: () => {
				if (this.unsubscribe) this.worker.kick();
			},
		});
		// Events derived from signals (a threshold crossed, a service gone unhealthy) re-enter the same path.
		const derived = (event: NotifiableEvent): void => this.track(this.handle(event));
		this.gate = new NodeEventGate(
			(event) => this.track(this.route(event)),
			opts.offlineGraceMs,
			opts.gateTimers,
		);
		this.thresholds = new ThresholdMonitor(db, derived, {
			now: () => opts.now().getTime(),
			ruleCacheMs: 15_000,
			...opts.threshold,
		});
		this.health = new ServiceHealthTracker(db, derived, opts.now);
	}

	/** Subscribe to the bus and start the delivery worker. */
	start(): void {
		if (this.unsubscribe) return;
		this.unsubscribe = onPlatformEvent((event) => this.track(this.handle(event)));
		this.worker.start();
	}

	async stop(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.gate.dispose();
		await this.settled();
		await this.worker.stop();
	}

	/** Wait until every event handed to the pipeline so far has been processed. */
	async settled(): Promise<void> {
		while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
	}

	/** Entry point for every platform event; tests call it directly instead of going through the bus. */
	async handle(event: PlatformEvent): Promise<void> {
		switch (event.kind) {
			case "node.metrics":
				await this.thresholds.observe(event);
				return;
			case "workload.status":
				await this.health.observe(event);
				return;
			case "node.offline":
			case "node.online":
				this.gate.offer(event);
				return;
			default:
				await this.route(event);
		}
	}

	private async route(event: NotifiableEvent): Promise<void> {
		await this.dispatcher.route(event);
	}

	private track(work: Promise<void>): void {
		const guarded = work
			.catch((err: unknown) => log.error({ err }, "handling an event failed"))
			.finally(() => this.inflight.delete(guarded));
		this.inflight.add(guarded);
	}
}
