import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";
import { formatBytes } from "@/features/runtime/metrics-model";

export type NodeCapacity =
	inferRouterOutputs<AppRouter>["metrics"]["node"]["capacity"]["items"][number];

export type CapacityNote = {
	tone: "neutral" | "warn" | "danger";
	/** One line a person can read at a glance. */
	headline: string;
	/** What it means and what to do, or null when there is nothing to do. */
	detail: string | null;
};

const MIB = 1024 * 1024;

/** Words for how much memory a server's services are promised; null when the server has no services or its memory is unknown. */
export function capacityNote(c: NodeCapacity): CapacityNote | null {
	if (c.totalMiB === null || c.level === null || c.serviceCount === 0) return null;
	const headline = `${formatBytes(c.committedMiB * MIB)} promised of ${formatBytes(c.totalMiB * MIB)}`;
	if (c.level === "over") {
		return {
			tone: "danger",
			headline,
			detail:
				"The memory limits add up to more than the server has. Everything runs until a busy moment, then the server can stop a service, a database or Berth itself. Lower a limit, stop something, or move a service to another server.",
		};
	}
	if (c.level === "tight") {
		return {
			tone: "warn",
			headline,
			detail:
				"Most of the memory is promised. Builds, the proxy and the system need room too, so a build or a traffic spike can push the server over.",
		};
	}
	return { tone: "neutral", headline, detail: null };
}
