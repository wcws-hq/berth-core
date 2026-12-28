import { isActiveStatus } from "@/features/deployments/deployment-model";
import type { ServiceStatus } from "@/features/runtime/service-status-model";
import type { NodeOption } from "./nodes";

/** Shown before the user confirms, whatever the service: the API's own warnings follow the result. */
export const MOVE_DATA_NOTICE =
	"Volume data is not migrated. The service starts with empty volumes on the new node; the data stays on the old node and is not deleted.";

export const MOVE_FLOW_NOTICE =
	"The new workload is deployed first. The old one keeps serving until the new one is healthy, then it is removed from its node. If the deployment fails, nothing changes.";

export interface MoveTarget {
	id: string;
	name: string;
	runtime: NodeOption["runtime"];
	disabled: boolean;
	/** Why the node cannot be chosen, or a short hint for the picker. */
	hint: string;
}

const UNAVAILABLE: Partial<Record<NodeOption["status"], string>> = {
	offline: "Offline",
	pending: "Not connected yet",
};

/** Nodes a service can move to: everything except the node it runs on and revoked nodes; offline ones are listed but disabled. */
export function moveTargets(options: readonly NodeOption[], currentNodeId: string): MoveTarget[] {
	return options
		.filter((n) => n.id !== currentNodeId && n.status !== "revoked")
		.map((n) => {
			const reason = UNAVAILABLE[n.status];
			return {
				id: n.id,
				name: n.name,
				runtime: n.runtime,
				disabled: reason !== undefined,
				hint: reason ?? n.runtime,
			};
		})
		.sort((a, b) => Number(a.disabled) - Number(b.disabled) || a.name.localeCompare(b.name));
}

/** The chosen node when it is still a valid target, else the first usable one (or null). */
export function resolveTarget(
	targets: readonly MoveTarget[],
	chosen: string | null,
): MoveTarget | null {
	return (
		targets.find((t) => t.id === chosen && !t.disabled) ?? targets.find((t) => !t.disabled) ?? null
	);
}

export type MoveAvailability = { allowed: true } | { allowed: false; reason: string };

/** Whether the header may offer a move now (the API enforces the same rules). */
export function moveAvailability(status: ServiceStatus | undefined): MoveAvailability {
	if (!status?.node) return { allowed: false, reason: "The service is not placed on a node." };
	if (status.desiredState === "stopped") {
		return { allowed: false, reason: "Start the service before you move it." };
	}
	if (status.latestDeployment && isActiveStatus(status.latestDeployment.status)) {
		return { allowed: false, reason: "A deployment is in progress." };
	}
	return { allowed: true };
}
