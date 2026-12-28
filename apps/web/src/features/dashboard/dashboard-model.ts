import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { formatBytes } from "@/features/runtime/metrics-model";

export type Overview = inferRouterOutputs<AppRouter>["metrics"]["overview"];

export interface HeadlineStat {
	key: "nodes" | "services" | "deployments" | "cpu";
	label: string;
	value: number;
	unit?: string;
	hint: string;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function nodesHint(o: Overview): string {
	const { total, offline, pending } = o.nodes;
	if (total === 0) return "None connected yet";
	const away = offline + pending;
	return away > 0 ? `of ${total}, ${away} not connected` : `of ${total}, all connected`;
}

function servicesHint(o: Overview): string {
	const { total, failed, degraded, starting } = o.services;
	if (total === 0) return "No services yet";
	if (failed + degraded > 0) return `of ${total}, ${failed + degraded} failed or degraded`;
	return starting > 0 ? `of ${total}, ${starting} starting` : `of ${total}`;
}

function deploymentsHint(o: Overview): string {
	const { total, succeeded, failed, active } = o.deployments;
	if (total === 0) return "Nothing deployed today";
	const parts = [`${succeeded} succeeded`, plural(failed, "failure")];
	if (active > 0) parts.push(`${active} running`);
	return parts.join(", ");
}

/** The four numbers at the top of the overview, each with one line of context. */
export function headlineStats(o: Overview): HeadlineStat[] {
	return [
		{ key: "nodes", label: "Servers online", value: o.nodes.online, hint: nodesHint(o) },
		{
			key: "services",
			label: "Services running",
			value: o.services.running,
			hint: servicesHint(o),
		},
		{
			key: "deployments",
			label: "Deployments, 24h",
			value: o.deployments.total,
			hint: deploymentsHint(o),
		},
		{
			key: "cpu",
			label: "Average CPU",
			value:
				o.resources.cpuPercentAvg === null ? 0 : Math.round(o.resources.cpuPercentAvg * 10) / 10,
			unit: "%",
			hint:
				o.resources.nodesReporting === 0
					? "No server is reporting"
					: `${formatBytes(o.resources.memoryUsedBytes)} of ${formatBytes(o.resources.memoryTotalBytes)} memory`,
		},
	];
}
