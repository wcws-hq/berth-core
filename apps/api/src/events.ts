import { EventEmitter } from "node:events";
import { getLogger } from "@wcws/logger";
import type { WorkloadPhase } from "@wcws/shared";

const log = getLogger("events");

/** Facts about a service or node that notification rules can subscribe to. */
export type NotifiableEvent = { organizationId: string; at: string } & (
	| {
			kind: "deployment.succeeded" | "deployment.failed" | "deployment.rolled_back";
			serviceId: string;
			deploymentId: string;
			error: string | null;
	  }
	| {
			/** A stepped canary moved to a new share of traffic, was promoted, or was rolled back. */
			kind: "canary.step" | "canary.promoted" | "canary.aborted";
			serviceId: string;
			deploymentId: string;
			/** Share of traffic the canary has now (100 once promoted, 0 once rolled back). */
			weight: number;
			/** The numbers or the reason behind the decision, one line. */
			detail: string;
	  }
	| {
			/** The autoscaler (or a person) changed the replica count of a running service. */
			kind: "autoscale.scaled";
			serviceId: string;
			fromReplicas: number;
			toReplicas: number;
			trigger: "auto" | "manual";
			/** The numbers or the reason behind the change, one line. */
			detail: string;
	  }
	| {
			/** A service was scaled to zero and now waits for its next request. */
			kind: "autoscale.slept";
			serviceId: string;
			trigger: "auto" | "manual";
			detail: string;
	  }
	| {
			/** A sleeping service woke up: by a request, a person or a deployment. */
			kind: "autoscale.woke";
			serviceId: string;
			replicas: number;
			trigger: "waker" | "manual" | "deploy";
			detail: string;
	  }
	| {
			kind: "backup.succeeded" | "backup.failed" | "restore.succeeded" | "restore.failed";
			serviceId: string;
			runId: string;
			error: string | null;
			/** The volume a volume backup or restore is about; absent for databases. */
			volume?: string | null;
	  }
	| { kind: "node.offline" | "node.online"; nodeId: string }
	| {
			kind: "node.resource_threshold";
			nodeId: string;
			/** The rule whose limits were crossed: thresholds are per rule, so only that rule is told. */
			ruleId: string;
			metric: "cpu" | "memory" | "disk";
			percent: number;
			limit: number;
			minutes: number;
	  }
	| { kind: "service.unhealthy"; serviceId: string; message: string | null }
	| { kind: "schedule.failed"; serviceId: string; scheduleId: string; runId: string; error: string }
	| { kind: "certificate.expiring"; certificateId: string; daysLeft: number }
	| {
			/** A check was confirmed down or slow (degraded). `detail` is the scrubbed reason, for members only. */
			kind: "uptime.down" | "uptime.degraded";
			checkId: string;
			/** The service the check is bound to, so rules scoped to a service or project match it. */
			serviceId: string | null;
			detail: string | null;
	  }
	| {
			/** A down check recovered. `downSec` is how long the incident lasted. */
			kind: "uptime.up";
			checkId: string;
			serviceId: string | null;
			downSec: number;
	  }
	| {
			/** The certificate a check saw is close to expiry. Announced once per level, worse levels again. */
			kind: "uptime.cert_expiring";
			checkId: string;
			serviceId: string | null;
			daysLeft: number;
			level: "warning" | "critical" | "expired";
	  }
	| {
			kind: "cleanup.completed" | "cleanup.failed";
			nodeId: string;
			runId: string;
			/** Null when the run failed before the node reported anything. */
			reclaimedBytes: number | null;
			error: string | null;
	  }
	| {
			/** A verified release newer than the installed version was found. Announced once per version, to every organization. */
			kind: "update.available";
			version: string;
			currentVersion: string;
			channel: string;
			critical: boolean;
	  }
	| {
			/** A server did not take the automatic agent update, which stopped it for the others. Announced once per version. */
			kind: "update.agent_failed";
			nodeId: string;
			/** The agent version the server was to move to. */
			version: string;
			agentVersion: string | null;
			reason: string;
	  }
);

/** Raw signals from the gateway; the notification module turns them into `NotifiableEvent`s. */
export type SignalEvent = { at: string } & (
	| {
			kind: "node.metrics";
			organizationId: string;
			nodeId: string;
			cpuPercent: number;
			memoryPercent: number | null;
			diskPercent: number | null;
	  }
	| {
			kind: "workload.status";
			nodeId: string;
			serviceId: string;
			phase: WorkloadPhase;
			message: string | null;
	  }
);

export type PlatformEvent = NotifiableEvent | SignalEvent;

type Listener = (event: PlatformEvent) => void | Promise<void>;

const CHANNEL = "platform";
const bus = new EventEmitter();
bus.setMaxListeners(0);

/**
 * Publish to every in-process subscriber. Sources (deploy engine, backup runner, gateway, scheduler)
 * call this and never wait for or depend on who listens; a failing listener is logged, never thrown at the source.
 */
export function publishPlatformEvent(event: PlatformEvent): void {
	bus.emit(CHANNEL, event);
}

/** Subscribe to all platform events. Returns the unsubscribe function. */
export function onPlatformEvent(listener: Listener): () => void {
	const safe = (event: PlatformEvent): void => {
		try {
			const result = listener(event);
			if (result) {
				result.catch((err: unknown) =>
					log.error({ err, kind: event.kind }, "event listener failed"),
				);
			}
		} catch (err) {
			log.error({ err, kind: event.kind }, "event listener failed");
		}
	};
	bus.on(CHANNEL, safe);
	return () => bus.off(CHANNEL, safe);
}
