import { canaryServiceName, dnsLabel, LABELS, labelsFor, shortHash } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";

export const ANNOTATIONS = {
	revisionId: "wcws.io/revision-id",
	podSecurityEnforce: "wcws.io/pod-security-enforce",
	desiredReplicas: "wcws.io/desired-replicas",
	secretHash: "wcws.io/secret-hash",
	strategy: "wcws.io/strategy",
	/** Digest of the config mount contents; a change rolls the pods. */
	configHash: "wcws.io/config-hash",
} as const;

/** Marks objects that are replaced as a set (hashed config, TLS secrets) so stale ones can be pruned by selector. */
export const OBJECT_KIND_LABEL = "wcws.io/object-kind";
export const OBJECT_KINDS = { config: "config", tls: "tls", basicAuth: "basic-auth" } as const;

/** Pod label that ties pods (and Service selectors) to one specific Deployment of a workload. */
export const DEPLOYMENT_LABEL = "wcws.io/deployment";
export const CANARY_LABEL = "wcws.io/canary";

export const APP_CONTAINER = "app";

const LABEL_VALUE_RE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/** Kubernetes label values are restricted; anything outside the grammar is replaced by a stable hash. */
export function labelSafe(value: string): string {
	return LABEL_VALUE_RE.test(value) ? value : `x-${shortHash(value, 16)}`;
}

/** Labels carried by every object the runtime creates for one workload. */
export function objectLabels(ref: WorkloadRef, revisionId?: string): Record<string, string> {
	return {
		...labelsFor(ref, revisionId ? labelSafe(revisionId) : undefined),
		[LABELS.workloadId]: labelSafe(ref.workloadId),
	};
}

export function workloadSelector(ref: WorkloadRef): string {
	return `${LABELS.workloadId}=${labelSafe(ref.workloadId)}`;
}

export function selectorLabels(ref: WorkloadRef, deploymentName: string): Record<string, string> {
	return { [LABELS.workloadId]: labelSafe(ref.workloadId), [DEPLOYMENT_LABEL]: deploymentName };
}

/** Names of every object derived from a workload. Primary Deployment and Service share the workload name. */
export const objectNames = {
	primary: (ref: WorkloadRef): string => dnsLabel(ref.name),
	blue: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-blue`),
	green: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-green`),
	canary: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-canary`),
	/** Service in front of the canary pods. Its name carries the revision, so access logs say which revision answered. */
	canaryService: (ref: WorkloadRef, revisionId: string): string =>
		canaryServiceName(ref.name, revisionId),
	envSecret: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-env`),
	pullSecret: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-pull`),
	pvc: (ref: WorkloadRef, volume: string): string => dnsLabel(`${ref.name}-${volume}`),
	ingress: (ref: WorkloadRef, index: number, tls: boolean): string =>
		dnsLabel(`${ref.name}-${index}${tls ? "-tls" : ""}`),
	redirectMiddleware: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-redirect-https`),
	redirectRuleMiddleware: (ref: WorkloadRef, rule: number): string =>
		dnsLabel(`${ref.name}-redirect-${rule}`),
	redirectIngress: (ref: WorkloadRef, rule: number, tls: boolean): string =>
		dnsLabel(`${ref.name}-r${rule}${tls ? "-tls" : ""}`),
	redirectRoute: (ref: WorkloadRef, rule: number, tls: boolean): string =>
		dnsLabel(`${ref.name}-r${rule}${tls ? "-tls" : ""}`),
	basicAuth: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-basic-auth`),
	/** One TLS Secret per delivered certificate; the name only depends on the certificate id. */
	tlsSecret: (ref: WorkloadRef, certificateId: string): string =>
		dnsLabel(`${ref.name}-tls-${shortHash(certificateId, 10)}`),
	/** NodePort Service (and the NetworkPolicy that lets traffic reach it) for published ports. */
	published: (ref: WorkloadRef): string => dnsLabel(`${ref.name}-published`),
	/** ConfigMap or Secret of one config mount; content-addressed so a change creates a new object. */
	configObject: (ref: WorkloadRef, mount: number, contentHash: string): string =>
		dnsLabel(`${ref.name}-cfg-${mount}-${contentHash}`),
	weighted: (ref: WorkloadRef, port: number): string => dnsLabel(`${ref.name}-wrr-${port}`),
	route: (ref: WorkloadRef, index: number, tls: boolean): string =>
		dnsLabel(`${ref.name}-${index}${tls ? "-tls" : ""}`),
};
