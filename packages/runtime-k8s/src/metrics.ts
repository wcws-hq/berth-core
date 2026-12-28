import type { WorkloadMetric } from "@wcws/runtime";
import { LABELS } from "@wcws/runtime";
import type { PodMetrics } from "./api";
import { parseQuantity } from "./quantity";

const MIB = 1024 * 1024;

/**
 * Sums pod metrics per workload. CPU is a percentage of one core (100 = one full core). The
 * metrics API carries no network counters, and the only source (kubelet stats through
 * nodes/proxy) is a privilege this agent deliberately lacks, so those fields stay 0.
 */
export function aggregateMetrics(pods: PodMetrics[]): WorkloadMetric[] {
	const byWorkload = new Map<string, WorkloadMetric>();
	for (const pod of pods) {
		const id = pod.metadata.labels?.[LABELS.workloadId];
		if (!id) continue;
		const entry = byWorkload.get(id) ?? {
			workloadId: id,
			cpuPercent: 0,
			memoryMiB: 0,
			netRxBytes: 0,
			netTxBytes: 0,
		};
		for (const c of pod.containers) {
			entry.cpuPercent += parseQuantity(c.usage.cpu) * 100;
			entry.memoryMiB += parseQuantity(c.usage.memory) / MIB;
		}
		byWorkload.set(id, entry);
	}
	return [...byWorkload.values()].map((m) => ({
		...m,
		cpuPercent: Math.round(m.cpuPercent * 100) / 100,
		memoryMiB: Math.round(m.memoryMiB * 100) / 100,
	}));
}
