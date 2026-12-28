import type {
	V1LimitRange,
	V1Namespace,
	V1NetworkPolicy,
	V1NetworkPolicyPeer,
	V1ResourceQuota,
} from "@kubernetes/client-node";
import { LABELS } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";

export type PodSecurityLevel = "restricted" | "baseline";

export type ScopeQuota = {
	requestsCpu: string;
	requestsMemory: string;
	limitsCpu: string;
	limitsMemory: string;
	pods: number;
	persistentVolumeClaims: number;
	requestsStorage: string;
	services: number;
	secrets: number;
	configMaps: number;
};

/** Generous per-environment ceiling: stops a runaway deployment, not normal use. */
export const DEFAULT_SCOPE_QUOTA: ScopeQuota = {
	requestsCpu: "16",
	requestsMemory: "32Gi",
	limitsCpu: "32",
	limitsMemory: "64Gi",
	pods: 200,
	persistentVolumeClaims: 50,
	requestsStorage: "500Gi",
	services: 100,
	secrets: 200,
	configMaps: 200,
};

export type ScopeConfig = {
	/** Namespace running the ingress controller (Traefik). */
	ingressNamespace: string;
	/** Labels identifying the ingress controller pods inside that namespace. */
	ingressPodLabels: Record<string, string>;
	quota: ScopeQuota;
};

export const DEFAULT_INGRESS_POD_LABELS = { "app.kubernetes.io/name": "traefik" };

const PSA = "pod-security.kubernetes.io";

/** Private, loopback-adjacent and link-local ranges: never reachable through the "internet" egress rule. */
const BLOCKED_V4 = [
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"100.64.0.0/10",
	"169.254.0.0/16",
	"127.0.0.0/8",
];
const BLOCKED_V6 = ["fc00::/7", "fe80::/10"];

const NETWORK_POLICY_NAMES = {
	denyAll: "wcws-default-deny",
	sameNamespace: "wcws-allow-same-namespace",
	ingressController: "wcws-allow-ingress-controller",
	dns: "wcws-allow-dns",
	internet: "wcws-allow-internet-egress",
} as const;

const QUOTA_NAME = "wcws-quota";
const LIMIT_RANGE_NAME = "wcws-limits";

export function scopeLabels(ref: Pick<WorkloadRef, "orgSlug" | "projectSlug" | "environmentSlug">) {
	return {
		[LABELS.managed]: "true",
		[LABELS.org]: ref.orgSlug,
		[LABELS.project]: ref.projectSlug,
		[LABELS.environment]: ref.environmentSlug,
	};
}

/** `enforce` is the profile the environment needs; audit and warn always use the strictest one. */
export function buildNamespace(
	ref: Pick<WorkloadRef, "orgSlug" | "projectSlug" | "environmentSlug">,
	name: string,
	enforce: PodSecurityLevel,
): V1Namespace {
	return {
		apiVersion: "v1",
		kind: "Namespace",
		metadata: {
			name,
			labels: {
				...scopeLabels(ref),
				[`${PSA}/enforce`]: enforce,
				[`${PSA}/enforce-version`]: "latest",
				[`${PSA}/audit`]: "restricted",
				[`${PSA}/audit-version`]: "latest",
				[`${PSA}/warn`]: "restricted",
				[`${PSA}/warn-version`]: "latest",
			},
		},
	};
}

export function buildNetworkPolicies(
	namespace: string,
	cfg: Pick<ScopeConfig, "ingressNamespace" | "ingressPodLabels">,
	labels: Record<string, string>,
): V1NetworkPolicy[] {
	const policy = (name: string, spec: V1NetworkPolicy["spec"]): V1NetworkPolicy => ({
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: { name, namespace, labels },
		spec,
	});

	const sameNamespacePeer: V1NetworkPolicyPeer = { podSelector: {} };
	const ingressController: V1NetworkPolicyPeer = {
		namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.ingressNamespace } },
		podSelector: { matchLabels: cfg.ingressPodLabels },
	};
	const kubeDns: V1NetworkPolicyPeer = {
		namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
		podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
	};

	return [
		policy(NETWORK_POLICY_NAMES.denyAll, {
			podSelector: {},
			policyTypes: ["Ingress", "Egress"],
		}),
		policy(NETWORK_POLICY_NAMES.sameNamespace, {
			podSelector: {},
			policyTypes: ["Ingress", "Egress"],
			ingress: [{ _from: [sameNamespacePeer] }],
			egress: [{ to: [sameNamespacePeer] }],
		}),
		policy(NETWORK_POLICY_NAMES.ingressController, {
			podSelector: {},
			policyTypes: ["Ingress"],
			ingress: [{ _from: [ingressController] }],
		}),
		policy(NETWORK_POLICY_NAMES.dns, {
			podSelector: {},
			policyTypes: ["Egress"],
			egress: [
				{
					to: [kubeDns],
					ports: [
						{ protocol: "UDP", port: 53 },
						{ protocol: "TCP", port: 53 },
					],
				},
			],
		}),
		policy(NETWORK_POLICY_NAMES.internet, {
			podSelector: {},
			policyTypes: ["Egress"],
			egress: [
				{
					to: [
						{ ipBlock: { cidr: "0.0.0.0/0", except: BLOCKED_V4 } },
						{ ipBlock: { cidr: "::/0", except: BLOCKED_V6 } },
					],
				},
			],
		}),
	];
}

export function buildResourceQuota(
	namespace: string,
	quota: ScopeQuota,
	labels: Record<string, string>,
): V1ResourceQuota {
	return {
		apiVersion: "v1",
		kind: "ResourceQuota",
		metadata: { name: QUOTA_NAME, namespace, labels },
		spec: {
			hard: {
				"requests.cpu": quota.requestsCpu,
				"requests.memory": quota.requestsMemory,
				"limits.cpu": quota.limitsCpu,
				"limits.memory": quota.limitsMemory,
				pods: String(quota.pods),
				persistentvolumeclaims: String(quota.persistentVolumeClaims),
				"requests.storage": quota.requestsStorage,
				services: String(quota.services),
				secrets: String(quota.secrets),
				configmaps: String(quota.configMaps),
			},
		},
	};
}

/** Defaults for containers that omit resources (our own always set them; this guards stray pods). */
export function buildLimitRange(namespace: string, labels: Record<string, string>): V1LimitRange {
	return {
		apiVersion: "v1",
		kind: "LimitRange",
		metadata: { name: LIMIT_RANGE_NAME, namespace, labels },
		spec: {
			limits: [
				{
					type: "Container",
					_default: { cpu: "500m", memory: "512Mi" },
					defaultRequest: { cpu: "100m", memory: "128Mi" },
				},
			],
		},
	};
}
