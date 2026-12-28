import type { ContainerSummary } from "@wcws/shared";

export type ManagedRow = {
	serviceId: string;
	/** Null when the service is not (or no longer) visible to the caller; the row then has no link. */
	projectId: string | null;
	name: string;
	project: string;
	environment: string;
	containers: number;
	running: number;
};

/**
 * Managed containers grouped per service: one row per workload, with how many replicas run. Unmanaged containers
 * (no workload) are left out, they are shown read-only in the full list. `projectOf` maps a service id to its
 * project id, so a row only links to a service the caller can open.
 */
export function managedRows(
	containers: readonly ContainerSummary[],
	projectOf: ReadonlyMap<string, string>,
): ManagedRow[] {
	const rows = new Map<string, ManagedRow>();
	for (const c of containers) {
		if (!c.managed || c.workload === null) continue;
		const row = rows.get(c.workload.workloadId) ?? {
			serviceId: c.workload.workloadId,
			projectId: projectOf.get(c.workload.workloadId) ?? null,
			name: c.workload.name,
			project: c.workload.project,
			environment: c.workload.environment,
			containers: 0,
			running: 0,
		};
		row.containers++;
		if (c.state === "running") row.running++;
		rows.set(row.serviceId, row);
	}
	return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export type DockerAction = "restart" | "stop" | "start";

/** Which lifecycle actions make sense for a workload right now. */
export function availableActions(row: Pick<ManagedRow, "containers" | "running">): DockerAction[] {
	if (row.running === 0) return ["start"];
	return ["restart", "stop"];
}
