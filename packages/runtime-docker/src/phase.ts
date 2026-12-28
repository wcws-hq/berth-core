import type { WorkloadPhase } from "@wcws/shared";

export type ContainerStateView = {
	/** Engine state string: created, running, paused, restarting, removing, exited, dead. */
	status: string;
	running: boolean;
	restarting: boolean;
	exitCode: number;
	oomKilled: boolean;
	/** Image or spec-defined engine health status, when the container has one. */
	health?: string;
};

export type ReplicaState = "ready" | "starting" | "unhealthy" | "pending" | "stopped" | "failed";

export function mapContainerState(view: ContainerStateView): {
	state: ReplicaState;
	detail?: string;
} {
	if (view.restarting || view.status === "restarting") {
		return { state: "failed", detail: `restarting after exit code ${view.exitCode}` };
	}
	if (view.running) {
		if (view.health === "starting") return { state: "starting", detail: "health check pending" };
		if (view.health === "unhealthy") return { state: "unhealthy", detail: "health check failing" };
		return { state: "ready" };
	}
	switch (view.status) {
		case "created":
			return { state: "pending" };
		case "paused":
			return { state: "stopped", detail: "paused" };
		case "removing":
			return { state: "stopped", detail: "being removed" };
		default:
			if (view.oomKilled) return { state: "failed", detail: "killed: out of memory" };
			if (view.status === "dead") return { state: "failed", detail: "container is dead" };
			// Workloads use restart policy unless-stopped, so a crashing process shows up as
			// "restarting" above. An exited container was stopped on purpose, whatever its exit
			// code (a graceful SIGTERM shutdown commonly exits non-zero).
			return {
				state: "stopped",
				...(view.exitCode !== 0 ? { detail: `exited with code ${view.exitCode}` } : {}),
			};
	}
}

export type AggregatedPhase = {
	phase: WorkloadPhase;
	readyReplicas: number;
	message?: string;
};

/** Folds per-replica states into the one phase the control plane shows. */
export function aggregatePhase(
	replicas: { state: ReplicaState; detail?: string }[],
	desiredReplicas: number,
): AggregatedPhase {
	const ready = replicas.filter((r) => r.state === "ready").length;
	const firstDetail = (state: ReplicaState) => replicas.find((r) => r.state === state)?.detail;

	if (replicas.length === 0) {
		return {
			phase: "stopped",
			readyReplicas: 0,
			message: "No containers exist for this workload.",
		};
	}
	if (desiredReplicas > 0 && ready >= desiredReplicas)
		return { phase: "running", readyReplicas: ready };
	if (ready > 0) {
		const problem = firstDetail("failed") ?? firstDetail("unhealthy") ?? firstDetail("starting");
		return {
			phase: "degraded",
			readyReplicas: ready,
			message: `${ready} of ${desiredReplicas} replicas ready${problem ? `: ${problem}` : ""}`,
		};
	}
	for (const state of ["failed", "unhealthy"] as const) {
		if (replicas.some((r) => r.state === state)) {
			return { phase: "failed", readyReplicas: 0, message: firstDetail(state) };
		}
	}
	if (replicas.some((r) => r.state === "starting")) {
		return { phase: "starting", readyReplicas: 0, message: firstDetail("starting") };
	}
	if (replicas.some((r) => r.state === "pending")) return { phase: "pending", readyReplicas: 0 };
	return { phase: "stopped", readyReplicas: 0 };
}
