import type { WorkloadMetric } from "@wcws/runtime";
import { MIB } from "./constants";

type CpuStats = {
	cpu_usage?: { total_usage?: number; percpu_usage?: number[] | null };
	system_cpu_usage?: number;
	online_cpus?: number;
};

/** The subset of the Engine `/containers/{id}/stats` payload the math needs. */
export type RawStats = {
	cpu_stats?: CpuStats;
	precpu_stats?: CpuStats;
	memory_stats?: { usage?: number; stats?: Record<string, number> };
	networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
};

export type StatsSample = {
	cpuPercent: number;
	memoryMiB: number;
	netRxBytes: number;
	netTxBytes: number;
};

/** Same formula as `docker stats`: percentage of one core, so 200 means two busy cores. */
export function cpuPercent(stats: RawStats): number {
	const cur = stats.cpu_stats;
	const prev = stats.precpu_stats;
	// No earlier sample (one-shot read): a delta against nothing would be the lifetime total.
	if (!prev?.system_cpu_usage || !prev.cpu_usage?.total_usage) return 0;
	const cpuDelta = (cur?.cpu_usage?.total_usage ?? 0) - (prev?.cpu_usage?.total_usage ?? 0);
	const systemDelta = (cur?.system_cpu_usage ?? 0) - (prev?.system_cpu_usage ?? 0);
	if (cpuDelta <= 0 || systemDelta <= 0) return 0;
	const cpus = cur?.online_cpus || cur?.cpu_usage?.percpu_usage?.length || 1;
	return round((cpuDelta / systemDelta) * cpus * 100);
}

/** Working set: usage minus reclaimable page cache (cgroup v2 `inactive_file`, v1 `total_inactive_file`/`cache`). */
export function memoryMiB(stats: RawStats): number {
	const usage = stats.memory_stats?.usage ?? 0;
	const s = stats.memory_stats?.stats ?? {};
	const cache = s.inactive_file ?? s.total_inactive_file ?? s.cache ?? 0;
	return round(Math.max(0, usage - cache) / MIB);
}

export function networkBytes(stats: RawStats): { rx: number; tx: number } {
	let rx = 0;
	let tx = 0;
	for (const nic of Object.values(stats.networks ?? {})) {
		rx += nic.rx_bytes ?? 0;
		tx += nic.tx_bytes ?? 0;
	}
	return { rx, tx };
}

export function toSample(stats: RawStats): StatsSample {
	const net = networkBytes(stats);
	return {
		cpuPercent: cpuPercent(stats),
		memoryMiB: memoryMiB(stats),
		netRxBytes: net.rx,
		netTxBytes: net.tx,
	};
}

/** Sums the replicas of one workload. */
export function sumSamples(workloadId: string, samples: StatsSample[]): WorkloadMetric {
	const total = samples.reduce(
		(acc, s) => ({
			cpuPercent: acc.cpuPercent + s.cpuPercent,
			memoryMiB: acc.memoryMiB + s.memoryMiB,
			netRxBytes: acc.netRxBytes + s.netRxBytes,
			netTxBytes: acc.netTxBytes + s.netTxBytes,
		}),
		{ cpuPercent: 0, memoryMiB: 0, netRxBytes: 0, netTxBytes: 0 },
	);
	return {
		workloadId,
		...total,
		cpuPercent: round(total.cpuPercent),
		memoryMiB: round(total.memoryMiB),
	};
}

function round(n: number): number {
	return Math.round(n * 100) / 100;
}
