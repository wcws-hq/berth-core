import { type CanaryRole, dnsLabel, parseCanaryBackend, scopeName } from "@wcws/runtime";
import type { AccessRecord, ServiceSpec } from "@wcws/shared";

/** What the router map needs to know about one service placed on the node that sent the records. */
export type RoutableService = {
	id: string;
	name: string;
	orgSlug: string;
	projectSlug: string;
	environmentSlug: string;
	domains: ServiceSpec["domains"];
};

export type RouteIndex = {
	/** Router and backend names start with `<scope>-<service>-`; the longest matching prefix wins. */
	prefixes: Array<{ prefix: string; serviceId: string }>;
	domains: Array<{ host: string; path: string; serviceId: string }>;
};

/**
 * Names the edge proxy gives routers and backends are derived from the workload's scope and name: Docker routers
 * are `<scope>-<name>-<domain index>[-tls]` and backends `<scope>-<name>-<port>`, Kubernetes backends
 * `<namespace>-<name>-<port>` (the namespace is the scope). A name that begins with a service's own prefix is that
 * service's. Longest prefix first, so `web-api` beats `web`. Only services of the node's organization that are
 * placed on the node are ever candidates, which is the isolation: a node cannot claim anyone else's service.
 */
export function buildRouteIndex(services: readonly RoutableService[]): RouteIndex {
	const prefixes = services.map((s) => ({
		prefix: `${dnsLabel(`${scopeName({ orgSlug: s.orgSlug, projectSlug: s.projectSlug, environmentSlug: s.environmentSlug })}-${s.name}`, 128)}-`,
		serviceId: s.id,
	}));
	prefixes.sort((a, b) => b.prefix.length - a.prefix.length);
	const domains = services.flatMap((s) =>
		s.domains.map((d) => ({ host: d.host.toLowerCase(), path: d.path, serviceId: s.id })),
	);
	domains.sort((a, b) => b.path.length - a.path.length);
	return { prefixes, domains };
}

/** The service a record belongs to and, during a stepped canary, which leg of it answered. */
export type Attribution = {
	serviceId: string | null;
	variant: CanaryRole | null;
	/** Eight character tag of the revision the answering leg runs (`revisionTag`); null without a variant. */
	revision: string | null;
};

/**
 * The service of a record (null when no service of this node matches: a probe, a stale route, another tenant)
 * and its canary leg. A canary rollout names the proxy's backends after their revision (`<prefix><port>-canary-<tag>`
 * on Docker, `<prefix>canary-<tag>-<port>` on Kubernetes), and the proxy logs the backend that answered; the leg
 * only counts when it belongs to the same service the record was attributed to, by the same prefix, so a node cannot
 * mark traffic as a canary of a service it does not run. On Kubernetes a service named like another service plus
 * `-canary` would be read as that other service (the longest prefix wins), which the unattributed canary then reports as
 * too little traffic: the rollout fails safe.
 */
export function attribute(index: RouteIndex, record: AccessRecord): Attribution {
	for (const name of [record.router, record.service]) {
		if (name === "") continue;
		const hit = index.prefixes.find((p) => name.startsWith(p.prefix));
		if (hit) return { serviceId: hit.serviceId, ...legOf(index, record.service, hit.serviceId) };
	}
	// Names did not say (an unmatched route has none): fall back to the domain the request was for.
	const byHost = index.domains.find(
		(d) =>
			d.host === record.host &&
			(record.path === d.path ||
				record.path.startsWith(d.path === "/" ? "/" : `${d.path.replace(/\/$/, "")}/`)),
	);
	return { serviceId: byHost?.serviceId ?? null, variant: null, revision: null };
}

function legOf(
	index: RouteIndex,
	backend: string,
	serviceId: string,
): { variant: CanaryRole | null; revision: string | null } {
	const prefix = index.prefixes.find(
		(p) => p.serviceId === serviceId && backend.startsWith(p.prefix),
	);
	const leg = prefix ? parseCanaryBackend(backend.slice(prefix.prefix.length)) : null;
	return leg ? { variant: leg.role, revision: leg.tag } : { variant: null, revision: null };
}
