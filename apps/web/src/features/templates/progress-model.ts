import { DEPLOYMENT_TERMINAL, type DeploymentStatus } from "@wcws/shared";

export interface PlannedService {
	id: string;
	name: string;
	dependsOn: readonly string[];
}

/** The deploy response's view of the first rollout level. `waiting` services are queued later by the server. */
export interface QueuedState {
	serviceId: string;
	state: "queued" | "failed" | "waiting";
	deploymentId: string | null;
	error: string | null;
}

export interface LatestDeployment {
	id: string;
	serviceId: string;
	status: DeploymentStatus;
	error: string | null;
	createdAt?: string;
}

export type ServiceProgressState = DeploymentStatus | "waiting" | "not_started";

interface ServiceProgress {
	serviceId: string;
	name: string;
	dependsOn: readonly string[];
	state: ServiceProgressState;
	deploymentId: string | null;
	error: string | null;
	/** Reached a final state for this rollout (succeeded or failed in some way). */
	finished: boolean;
}

export interface RolloutSummary {
	services: ServiceProgress[];
	total: number;
	succeeded: number;
	failed: number;
	/** Every service reached a final state. */
	finished: boolean;
}

const isTerminal = (state: ServiceProgressState): boolean =>
	(DEPLOYMENT_TERMINAL as readonly string[]).includes(state);

/**
 * Merges what the deploy call promised with the deployments the server has since created.
 * `deployments` must be newest first (as `deployment.list` returns them); the first match for a
 * service wins. A service with no deployment yet is `waiting` for its dependencies, or failed when
 * the server said it could not queue it.
 */
export function summarizeRollout(
	planned: readonly PlannedService[],
	queued: readonly QueuedState[],
	deployments: readonly LatestDeployment[],
): RolloutSummary {
	const latest = new Map<string, LatestDeployment>();
	for (const d of deployments) if (!latest.has(d.serviceId)) latest.set(d.serviceId, d);
	const promised = new Map(queued.map((q) => [q.serviceId, q]));

	const services = planned.map((p): ServiceProgress => {
		const dep = latest.get(p.id);
		const promise = promised.get(p.id);
		if (dep) {
			return {
				serviceId: p.id,
				name: p.name,
				dependsOn: p.dependsOn,
				state: dep.status,
				deploymentId: dep.id,
				error: dep.error,
				finished: isTerminal(dep.status),
			};
		}
		if (promise?.state === "failed") {
			return {
				serviceId: p.id,
				name: p.name,
				dependsOn: p.dependsOn,
				state: "failed",
				deploymentId: null,
				error: promise.error ?? "The deployment could not be queued.",
				finished: true,
			};
		}
		return {
			serviceId: p.id,
			name: p.name,
			dependsOn: p.dependsOn,
			state:
				promise?.state === "queued" ? "queued" : p.dependsOn.length > 0 ? "waiting" : "not_started",
			deploymentId: promise?.deploymentId ?? null,
			error: null,
			finished: false,
		};
	});

	// The server never creates a deployment for a service whose dependency did not come up, so without
	// this such a service would read "waiting" forever.
	const settled = new Map(services.map((s) => [s.name, s]));
	for (let changed = true; changed; ) {
		changed = false;
		for (const s of services) {
			if (s.state !== "waiting") continue;
			const blocked = s.dependsOn.find((d) => {
				const dep = settled.get(d);
				return dep?.finished && dep.state !== "succeeded";
			});
			if (!blocked) continue;
			s.state = "failed";
			s.error = `Not deployed because ${blocked} did not come up.`;
			s.finished = true;
			changed = true;
		}
	}

	const succeeded = services.filter((s) => s.state === "succeeded").length;
	const failed = services.filter((s) => s.finished && s.state !== "succeeded").length;
	return {
		services,
		total: services.length,
		succeeded,
		failed,
		finished: services.every((s) => s.finished),
	};
}

const LABELS: Record<ServiceProgressState, string> = {
	waiting: "Waiting for dependencies",
	not_started: "Starting",
	queued: "Queued",
	building: "Building",
	pushing: "Pushing image",
	scanning: "Scanning image",
	deploying: "Deploying",
	healthcheck: "Health check",
	succeeded: "Running",
	failed: "Failed",
	cancelled: "Cancelled",
	rolled_back: "Rolled back",
};

export const progressLabel = (state: ServiceProgressState): string => LABELS[state];

export function progressTone(
	state: ServiceProgressState,
): "success" | "danger" | "warn" | "accent" | "muted" {
	if (state === "succeeded") return "success";
	if (state === "failed") return "danger";
	if (state === "cancelled" || state === "rolled_back") return "warn";
	if (state === "waiting" || state === "not_started" || state === "queued") return "muted";
	return "accent";
}

/** One-line outcome for the banner above the rows. */
export function rolloutHeadline(summary: RolloutSummary): string {
	if (!summary.finished) {
		return `${summary.succeeded} of ${summary.total} running`;
	}
	if (summary.failed === 0) {
		return summary.total === 1
			? "The service is running"
			: `All ${summary.total} services are running`;
	}
	return `${summary.failed} of ${summary.total} did not come up`;
}

/**
 * The stage timeline is shown while a deployment is moving and once it succeeded. A failed run
 * only reports a status here, not the stage that broke, so the error text speaks for itself.
 */
export const showsTimeline = (
	state: ServiceProgressState,
): state is Exclude<DeploymentStatus, "failed" | "cancelled" | "rolled_back"> =>
	state !== "waiting" &&
	state !== "not_started" &&
	state !== "failed" &&
	state !== "cancelled" &&
	state !== "rolled_back";
