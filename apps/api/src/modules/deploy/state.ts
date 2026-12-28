import type { DeploymentStatus, DeployTrigger } from "@wcws/shared";

/** Statuses a worker is executing. Mirrors the partial unique index on `deployment`. */
export const IN_FLIGHT: readonly DeploymentStatus[] = [
	"building",
	"pushing",
	"scanning",
	"deploying",
	"healthcheck",
];

/** Non-terminal: waiting or running. */
export const PENDING_OR_RUNNING: readonly DeploymentStatus[] = ["queued", ...IN_FLIGHT];

/** Values of `deployment.trigger` (a CHECK constraint lists them). */
type DbTrigger = "manual" | "rollback" | "webhook" | "preview" | "template" | "restart" | "api";

/**
 * Trigger of the deployment that `service.moveToNode` queues. The CHECK constraint has no dedicated value and
 * nothing else queues "api", so it marks a move: the pipeline then adopts the new placement once the target is
 * healthy, removes the old workload and writes the closing audit entry.
 */
export const MOVE_TRIGGER = "api";

/** Triggers that redeploy an image that was already built: they never run a build. */
export const REUSE_TRIGGERS: readonly string[] = ["rollback", "restart"];

/** Window in which an identical pending deployment answers a repeated request (double click, retried webhook). */
export const DUPLICATE_WINDOW_MS = 10_000;

export type QueueTrigger = {
	kind: DbTrigger;
	userId: string | null;
	commit: string | null;
};

export function toQueueTrigger(trigger: DeployTrigger): QueueTrigger {
	switch (trigger.type) {
		case "webhook":
		case "preview":
			return { kind: trigger.type, userId: null, commit: trigger.commit ?? null };
		default:
			return { kind: trigger.type, userId: trigger.userId, commit: null };
	}
}

/**
 * The runtimes report a rollout that failed but left the previous revision serving as an error whose
 * message says so (Docker: "The previous revision is still serving."; Kubernetes: "...is serving
 * traffic again."). That text is the contract between the drivers and this engine.
 */
export function reportsRollback(message: string): boolean {
	return /previous revision is still serving|serving traffic again/i.test(message);
}
