import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@wcws/api/router";

type Outputs = inferRouterOutputs<AppRouter>["requests"];
export type RequestSeries = Outputs["series"];
export type RequestSummary = Outputs["summary"];

export const STATUS_CLASS_OPTIONS = [
	{ value: "all", label: "Any status" },
	{ value: "2xx", label: "2xx success" },
	{ value: "3xx", label: "3xx redirect" },
	{ value: "4xx", label: "4xx client error" },
	{ value: "5xx", label: "5xx server error" },
] as const;

export type StatusClassFilter = (typeof STATUS_CLASS_OPTIONS)[number]["value"];

export const formatMs = (ms: number | null): string => {
	if (ms === null) return "none";
	if (ms < 10) return `${ms.toFixed(1)} ms`;
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
};

export const formatRatio = (ratio: number | null): string =>
	ratio === null ? "none" : `${(ratio * 100).toFixed(ratio < 0.1 ? 2 : 1)}%`;

export const formatCount = (n: number): string =>
	n >= 1_000_000
		? `${(n / 1_000_000).toFixed(1)}M`
		: n >= 10_000
			? `${(n / 1000).toFixed(1)}k`
			: String(n);

/** Requests per minute for each bucket of a series (buckets can be longer than a minute). */
export function perMinute(series: Pick<RequestSeries, "requests" | "stepSec">): number[] {
	const minutes = Math.max(1, series.stepSec / 60);
	return series.requests.map((n) => n / minutes);
}

/** Error rate as a percentage, one value per bucket; a bucket without requests stays out so the chart shows a gap. */
export function errorPercent(series: Pick<RequestSeries, "errorRate">): Array<number | null> {
	return series.errorRate.map((r) => (r === null ? null : r * 100));
}

export type SourceState = "no-servers" | "waiting" | "collecting";

/**
 * What the page should say when there is nothing to chart: no server at all, servers that never produced a record
 * (the proxy was not prepared with the access log yet, or nothing has been requested), or data.
 */
export function sourceState(summary: Pick<RequestSummary, "sources" | "total">): SourceState {
	if (summary.sources.length === 0) return "no-servers";
	if (summary.total > 0 || summary.sources.some((s) => s.lastRequestAt !== null))
		return "collecting";
	return "waiting";
}

/** Nodes that are online but have never sent a request record, with a word on why that can be. */
export function silentSources(
	sources: RequestSummary["sources"],
): Array<{ name: string; hint: string }> {
	return sources
		.filter((s) => s.lastRequestAt === null && s.status !== "pending" && s.status !== "revoked")
		.map((s) => ({
			name: s.name,
			hint:
				s.runtime === "kubernetes"
					? "Kubernetes: the Traefik chart needs accessLog enabled with the JSON format (deploy/k8s/traefik-values.yaml)."
					: s.status === "online"
						? "Docker: the edge proxy writes the access log after its next prepare. Run Prepare on the server page, or deploy something with a domain."
						: "The server is offline.",
		}));
}
