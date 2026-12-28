import { createHash } from "node:crypto";
import { PLATFORM_NAME_PREFIX, type WorkloadRef } from "@wcws/shared";

export const LABELS = {
	managed: "wcws.io/managed",
	workloadId: "wcws.io/workload-id",
	org: "wcws.io/org",
	project: "wcws.io/project",
	environment: "wcws.io/environment",
	name: "wcws.io/name",
	revision: "wcws.io/revision",
	replica: "wcws.io/replica",
} as const;

/** Label the builder puts on every image it builds; images built before the managed label existed carry only this. */
export const IMAGE_BUILD_LABEL = "wcws.io/build-id";

/** True for a resource Berth created: the managed label is the only thing that makes it ours to clean up. */
export function isManagedLabels(labels: Record<string, string> | null | undefined): boolean {
	return labels?.[LABELS.managed] === "true";
}

/** A built image counts as managed through the managed label, or through the build label older builds set. */
export function isManagedImageLabels(labels: Record<string, string> | null | undefined): boolean {
	return isManagedLabels(labels) || (labels?.[IMAGE_BUILD_LABEL] ?? "") !== "";
}
/** Docker network shared by every container the ingress proxy must reach. */
export const EDGE_NETWORK = `${PLATFORM_NAME_PREFIX}edge`;
export const EDGE_PROXY_CONTAINER = "wcws-edge-proxy";

export function shortHash(input: string, length = 8): string {
	return createHash("sha256").update(input).digest("hex").slice(0, length);
}

/**
 * RFC 1123 label (max 63 chars). When the input has to be shortened, a hash of the
 * full value is appended so distinct long names cannot collide.
 */
export function dnsLabel(input: string, max = 63): string {
	const clean = input
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	if (clean.length <= max && clean === input) return clean;
	const suffix = shortHash(input, 6);
	const head = clean.slice(0, max - suffix.length - 1).replace(/-$/, "");
	return `${head}-${suffix}`;
}

export function scopeKey(
	ref: Pick<WorkloadRef, "orgSlug" | "projectSlug" | "environmentSlug">,
): string {
	return `${ref.orgSlug}-${ref.projectSlug}-${ref.environmentSlug}`;
}

/**
 * Docker user-defined network, and Kubernetes namespace, for one project environment.
 * Slugs may contain hyphens, so `web-app`+`prod` and `web`+`app-prod` would flatten to the same
 * string; a hash of the unambiguous `org/project/env` triple keeps every environment separate.
 */
export function scopeName(
	ref: Pick<WorkloadRef, "orgSlug" | "projectSlug" | "environmentSlug">,
): string {
	const triple = `${ref.orgSlug}/${ref.projectSlug}/${ref.environmentSlug}`;
	return `${dnsLabel(`${PLATFORM_NAME_PREFIX}${scopeKey(ref)}`, 56)}-${shortHash(triple, 6)}`;
}

/**
 * The container name is also its hostname on the environment network: the edge proxy reaches a replica as
 * `http://<name>:<port>`, and Docker's DNS only resolves a valid label (63 characters at most). A longer name
 * left every route to the workload answering 502, so the name is shortened with a hash of the full value, which
 * keeps revisions and replicas distinct.
 */
export function containerName(ref: WorkloadRef, revisionId: string, replica: number): string {
	return dnsLabel(`${scopeName(ref)}-${ref.name}-${shortHash(revisionId, 6)}-${replica}`, 63);
}

export function volumeName(ref: WorkloadRef, volume: string): string {
	return dnsLabel(`${scopeName(ref)}-${ref.name}-${volume}`, 128);
}

export function labelsFor(ref: WorkloadRef, revisionId?: string): Record<string, string> {
	return {
		[LABELS.managed]: "true",
		[LABELS.workloadId]: ref.workloadId,
		[LABELS.org]: ref.orgSlug,
		[LABELS.project]: ref.projectSlug,
		[LABELS.environment]: ref.environmentSlug,
		[LABELS.name]: ref.name,
		...(revisionId ? { [LABELS.revision]: revisionId } : {}),
	};
}

export function routerName(ref: WorkloadRef, domainIndex: number): string {
	return dnsLabel(`${scopeName(ref)}-${ref.name}-${domainIndex}`, 128);
}

/** Eight hex characters naming a revision inside proxy service names, so access logs can tell revisions apart. */
export function revisionTag(revisionId: string): string {
	return shortHash(revisionId, 8);
}

export type CanaryRole = "stable" | "canary";

/** Docker: the backend of one leg of a weighted service, `<scope>-<name>-<port>-<role>-<tag>`. */
export function canaryBackendName(base: string, role: CanaryRole, revisionId: string): string {
	return `${base}-${role}-${revisionTag(revisionId)}`;
}

/** Kubernetes: the Service in front of the canary pods. The ingress controller logs it as `<namespace>-<name>-<port>`. */
export function canaryServiceName(name: string, revisionId: string): string {
	return dnsLabel(`${name}-canary-${revisionTag(revisionId)}`);
}

const DOCKER_BACKEND_RE = /^\d+-(stable|canary)-([0-9a-f]{8})$/;
const K8S_BACKEND_RE = /^canary-([0-9a-f]{8})-\d+$/;

/**
 * Which leg of a canary a proxy service name is, given what follows the workload's `<scope>-<name>-` prefix.
 * Null for every other backend (an ordinary service, the weighted parent, a redirect).
 */
export function parseCanaryBackend(rest: string): { role: CanaryRole; tag: string } | null {
	const docker = DOCKER_BACKEND_RE.exec(rest);
	if (docker) return { role: docker[1] === "canary" ? "canary" : "stable", tag: docker[2] ?? "" };
	const k8s = K8S_BACKEND_RE.exec(rest);
	return k8s ? { role: "canary", tag: k8s[1] ?? "" } : null;
}
