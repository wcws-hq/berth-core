import { getLogger } from "@wcws/logger";
import {
	AppError,
	DNS_PROVIDER_KINDS,
	DomainSchema,
	HashedBasicAuthSchema,
	HOSTNAME_RE,
	MAX_REDIRECTS,
	parseRedirectTarget,
	routePath,
	WILDCARD_HOSTNAME_RE,
} from "@wcws/shared";
import { z } from "zod";
import { DOCKER_LABELS } from "./constants";
import type { WorkloadRouting } from "./container-spec";

const log = getLogger("runtime.labels");

/** The volume label of a volume or helper container; reserved with the rest so no image can claim it. */
const VOLUME_LABEL = "wcws.io/volume";

/**
 * Every label in the `wcws.io/` namespace that Berth reads back from a container as state. A container's labels are
 * its image's labels overlaid with the ones set at creation, so a label the runtime does not set itself survives from
 * the image: these keys are therefore always set explicitly on every container the runtime creates (empty when the
 * feature is off, see `reservedLabelDefaults`), and an image that carries one is refused at deploy time.
 */
export const RESERVED_LABEL_KEYS: readonly string[] = [
	...Object.values(DOCKER_LABELS),
	VOLUME_LABEL,
];

/** An explicit empty value for every reserved label, to be overlaid with the real values of the container. */
export function reservedLabelDefaults(): Record<string, string> {
	return Object.fromEntries(RESERVED_LABEL_KEYS.map((key) => [key, ""]));
}

/** The reserved labels an image carries; non-empty means the image is trying to speak for the runtime. */
function reservedLabelsOf(labels: Record<string, string> | null | undefined): string[] {
	return Object.keys(labels ?? {}).filter((key) => RESERVED_LABEL_KEYS.includes(key));
}

/** Throws the deploy-time policy error for an image that carries reserved labels. Names the keys, never the values. */
export function assertNoReservedLabels(
	image: string,
	labels: Record<string, string> | null | undefined,
): void {
	const found = reservedLabelsOf(labels);
	if (found.length === 0) return;
	throw new AppError(
		"POLICY_VIOLATION",
		`The image ${image.split("@")[0]} carries labels that are reserved for ${"Berth"} (${found.join(", ")}). Remove them from the image (the LABEL lines of its Dockerfile) and build it again.`,
	);
}

/* ------------------------------------------------------------------ routing label */

const host = z
	.string()
	.refine((h) => HOSTNAME_RE.test(h) || WILDCARD_HOSTNAME_RE.test(h), "a valid hostname");

const RedirectSchema = z.strictObject({
	origin: z.union([z.number().int().min(0).max(MAX_REDIRECTS), z.literal("www")]),
	fromHost: host,
	fromPath: routePath,
	toUrl: z
		.string()
		.refine((url) => typeof parseRedirectTarget(url) !== "string", "a redirect target"),
	permanent: z.boolean(),
	preservePath: z.boolean(),
	secure: z.boolean(),
});

const CertificateFilesSchema = z.strictObject({
	certFile: z.string().max(300),
	keyFile: z.string().max(300),
});

const id = z.string().min(1).max(64);

/**
 * What the `wcws.io/routing` label may carry. The same validators the control plane uses (hostnames, paths, a numeric
 * port, redirect targets, bcrypt hashes), and no key that is not listed: a port such as `80@169.254.169.254:80` or an
 * extra field is refused, not passed on to the proxy configuration.
 */
const WorkloadRoutingSchema = z.strictObject({
	domains: z.array(DomainSchema.strict()).max(32),
	redirects: z
		.array(RedirectSchema)
		.max(MAX_REDIRECTS * 4)
		.optional(),
	basicAuth: HashedBasicAuthSchema.strict().optional(),
	certificates: z.record(id, CertificateFilesSchema).optional(),
	dnsResolvers: z.record(id, z.enum(DNS_PROVIDER_KINDS)).optional(),
});

/** The routing a label carries, or undefined when there is none (absent or empty) or it is not valid (logged). */
export function parseRoutingLabel(raw: string | undefined): WorkloadRouting | undefined {
	if (raw === undefined || raw === "") return undefined;
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		log.warn("ignoring a routing label that is not JSON");
		return undefined;
	}
	const parsed = WorkloadRoutingSchema.safeParse(json);
	if (!parsed.success) {
		log.warn(
			{ issues: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`) },
			"ignoring a routing label that is not valid",
		);
		return undefined;
	}
	return parsed.data as WorkloadRouting;
}

/** The hosts (with paths) a routing claims: its domains and the sources of its redirects. */
function claimsOf(routing: WorkloadRouting): string[] {
	return [
		...routing.domains.map((d) => `${d.host}${d.path}`),
		...(routing.redirects ?? []).map((r) => `${r.fromHost}${r.fromPath}`),
	];
}

/**
 * A routing restored from labels may not claim a host and path that another workload on this node already serves or
 * redirects: the node has no list of the control plane's host claims, but it can see its own, and a restore must
 * never take over a route that belongs to someone else.
 */
export function assertClaimsUnshared(
	routing: WorkloadRouting,
	others: readonly { workloadId: string; routing: WorkloadRouting }[],
): void {
	const taken = new Set(others.flatMap((o) => claimsOf(o.routing)));
	const clash = claimsOf(routing).find((claim) => taken.has(claim));
	if (clash !== undefined) {
		throw new AppError(
			"POLICY_VIOLATION",
			"The routing of this workload claims a host that another workload on this node already uses; it was not restored.",
		);
	}
}
