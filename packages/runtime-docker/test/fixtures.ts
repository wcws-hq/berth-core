import { type DesiredWorkload, DesiredWorkloadSchema } from "@wcws/shared";

export const WHOAMI = "traefik/whoami:v1.12.0";

type Overrides = {
	name?: string;
	revisionId?: string;
	image?: string;
	spec?: Record<string, unknown>;
	secrets?: Record<string, string>;
	env?: Record<string, string>;
	workloadId?: string;
	environmentSlug?: string;
	podSecurityEnforce?: "restricted" | "baseline";
	/** Extra top-level fields of the desired workload (basicAuth, certificates, publishPolicy). */
	top?: Record<string, unknown>;
};

/** A valid DesiredWorkload (parsed through the real schema so defaults match production). */
export function desiredWorkload(o: Overrides = {}): DesiredWorkload {
	const name = o.name ?? "web";
	return DesiredWorkloadSchema.parse({
		workloadId: o.workloadId ?? `svc_${name}`,
		revisionId: o.revisionId ?? "rev_1",
		orgSlug: "wcwstest",
		projectSlug: "shop",
		environmentSlug: o.environmentSlug ?? "dev",
		name,
		image: o.image ?? WHOAMI,
		secrets: o.secrets ?? {},
		podSecurityEnforce: o.podSecurityEnforce ?? "restricted",
		...(o.top ?? {}),
		spec: {
			replicas: 1,
			env: { WHOAMI_NAME: o.revisionId ?? "rev_1", ...(o.env ?? {}) },
			ports: [{ container: 80 }],
			resources: { cpuMillis: 250, memoryMiB: 64 },
			strategy: { type: "rolling", canaryPercent: 50, healthGateSec: 5, autoRollback: true },
			...(o.spec ?? {}),
		},
	});
}
