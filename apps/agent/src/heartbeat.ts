import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { getLogger } from "@wcws/logger";
import type { Runtime } from "@wcws/runtime";
import type { AgentHeartbeat } from "@wcws/shared";
import type { WorkloadRegistry } from "./registry";
import { type Clock, errorMessage, withDeadline } from "./util";

const log = getLogger("agent.heartbeat");

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const RUNTIME_CALL_DEADLINE_MS = 8_000;

type CpuTimes = { idle: number; total: number };

function sampleCpu(): CpuTimes {
	let idle = 0;
	let total = 0;
	for (const { times } of cpus()) {
		idle += times.idle;
		total += times.user + times.nice + times.sys + times.idle + times.irq;
	}
	return { idle, total };
}

function finiteNonNegative(n: number): number {
	return Number.isFinite(n) && n > 0 ? n : 0;
}

async function memoryUsedMiB(): Promise<{ used: number; total: number }> {
	const total = totalmem();
	let available = freemem();
	if (process.platform === "linux") {
		// freemem() ignores reclaimable cache on Linux, which would make every node look full.
		try {
			const meminfo = await readFile("/proc/meminfo", "utf8");
			const match = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
			if (match?.[1]) available = Number(match[1]) * 1024;
		} catch {
			// Keep the freemem() figure.
		}
	}
	return { used: Math.max(0, total - available) / MIB, total: total / MIB };
}

/**
 * Interfaces whose traffic is also counted on another interface: loopback, and the virtual devices of container
 * networking (bridges, veth pairs, overlays, CNI plugins). What remains are the machine's own links.
 */
const VIRTUAL_INTERFACE =
	/^(lo|veth|br-|docker|cni|flannel|cali|vxlan|kube|tun|tap|virbr|lxc|cilium|weave)/;

/** Bytes received and sent by the machine's physical interfaces, from the text of `/proc/net/dev`. */
export function parseProcNetDev(text: string): { rxBytes: number; txBytes: number } {
	let rxBytes = 0;
	let txBytes = 0;
	for (const row of text.split("\n")) {
		const colon = row.indexOf(":");
		if (colon < 0) continue;
		const name = row.slice(0, colon).trim();
		if (name === "" || VIRTUAL_INTERFACE.test(name)) continue;
		const fields = row
			.slice(colon + 1)
			.trim()
			.split(/\s+/)
			.map(Number);
		const rx = fields[0];
		const tx = fields[8];
		if (rx === undefined || tx === undefined || !Number.isFinite(rx) || !Number.isFinite(tx))
			continue;
		rxBytes += rx;
		txBytes += tx;
	}
	return { rxBytes, txBytes };
}

async function readHostNetwork(): Promise<{ rxBytes: number; txBytes: number } | null> {
	try {
		return parseProcNetDev(await readFile("/proc/net/dev", "utf8"));
	} catch {
		return null;
	}
}

/** Node-level CPU, memory, disk and network, computed from node:os, statfs and /proc/net/dev. */
export class NodeSampler {
	private previous: CpuTimes = sampleCpu();

	/** `hostNetwork` reads the machine's interface counters; otherwise the heartbeat falls back to the workloads' sum. */
	constructor(
		private readonly diskPath: string,
		private readonly hostNetwork = false,
	) {}

	async sample(): Promise<AgentHeartbeat["node"]> {
		const current = sampleCpu();
		const idleDelta = current.idle - this.previous.idle;
		const totalDelta = current.total - this.previous.total;
		this.previous = current;
		const cpuPercent = totalDelta > 0 ? (1 - idleDelta / totalDelta) * 100 : 0;
		const mem = await memoryUsedMiB();
		const node: AgentHeartbeat["node"] = {
			cpuPercent: Math.min(100, finiteNonNegative(cpuPercent)),
			memoryUsedMiB: finiteNonNegative(mem.used),
			memoryTotalMiB: finiteNonNegative(mem.total),
		};
		try {
			const fs = await statfs(this.diskPath);
			node.diskTotalGiB = (fs.blocks * fs.bsize) / GIB;
			node.diskUsedGiB = ((fs.blocks - fs.bfree) * fs.bsize) / GIB;
		} catch (e) {
			log.debug({ err: errorMessage(e) }, "disk usage unavailable");
		}
		const net = this.hostNetwork ? await readHostNetwork() : null;
		if (net) {
			node.netRxBytes = net.rxBytes;
			node.netTxBytes = net.txBytes;
		}
		return node;
	}
}

export type HeartbeatDeps = {
	runtime: Runtime;
	registry: WorkloadRegistry;
	sampler: NodeSampler;
	clock: Clock;
};

export async function buildHeartbeat(deps: HeartbeatDeps): Promise<AgentHeartbeat> {
	const refs = deps.registry.list();
	const [node, metrics, statuses] = await Promise.all([
		deps.sampler.sample(),
		withDeadline(deps.runtime.metrics(), RUNTIME_CALL_DEADLINE_MS, "runtime metrics").catch(
			(e: unknown) => {
				log.warn({ err: errorMessage(e) }, "runtime metrics unavailable");
				return [];
			},
		),
		refs.length === 0
			? Promise.resolve([])
			: withDeadline(deps.runtime.status(refs), RUNTIME_CALL_DEADLINE_MS, "runtime status").catch(
					(e: unknown) => {
						log.warn({ err: errorMessage(e) }, "runtime status unavailable");
						return [];
					},
				),
	]);
	// Without host counters the node's traffic is what its workloads moved; those counters are what the runtime reports.
	const workloadNet = metrics.reduce(
		(sum, m) => ({
			rx: sum.rx + finiteNonNegative(m.netRxBytes),
			tx: sum.tx + finiteNonNegative(m.netTxBytes),
		}),
		{ rx: 0, tx: 0 },
	);
	return {
		type: "heartbeat",
		ts: deps.clock.now(),
		node: {
			...node,
			netRxBytes: node.netRxBytes ?? workloadNet.rx,
			netTxBytes: node.netTxBytes ?? workloadNet.tx,
		},
		workloads: metrics.slice(0, 1000).map((m) => ({
			workloadId: m.workloadId,
			cpuPercent: finiteNonNegative(m.cpuPercent),
			memoryMiB: finiteNonNegative(m.memoryMiB),
			netRxBytes: finiteNonNegative(m.netRxBytes),
			netTxBytes: finiteNonNegative(m.netTxBytes),
		})),
		statuses: statuses.slice(0, 1000),
	};
}
