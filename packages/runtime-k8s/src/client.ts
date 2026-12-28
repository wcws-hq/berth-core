import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { KubeConfig } from "@kubernetes/client-node";
import type { ScopeQuota } from "./manifests/scope";

export type K8sRuntimeOptions = {
	/** Run inside the cluster with the pod's ServiceAccount token. Mutually exclusive with `kubeconfigPath`. */
	inCluster?: boolean;
	/** Explicit kubeconfig file. The ambient `KUBECONFIG` and `~/.kube/config` are never consulted. */
	kubeconfigPath?: string;
	/** Required when the kubeconfig defines more than one context. */
	context?: string;
	/** Namespace where Traefik runs. Default `wcws-ingress`. */
	ingressNamespace?: string;
	/** Overrides for the per-environment ResourceQuota. */
	quota?: Partial<ScopeQuota>;
	/** Rollout deadline in seconds. Default 300. */
	rolloutTimeoutSec?: number;
	/** Cluster poll interval in milliseconds. Default 1500. */
	pollMs?: number;
	/** Display name when running in-cluster (a kubeconfig supplies its own). */
	clusterName?: string;
};

type LoadedConfig = { kc: KubeConfig; clusterName: string };

/**
 * Builds the client configuration from an explicit source only. Falling back to whatever context
 * happens to be current would let a deploy land on the wrong cluster, so there is no fallback.
 */
export function loadKubeConfig(opts: K8sRuntimeOptions): LoadedConfig {
	const kc = new KubeConfig();
	if (opts.inCluster) {
		if (opts.kubeconfigPath || opts.context) {
			throw new Error("K8sRuntime: inCluster cannot be combined with kubeconfigPath or context");
		}
		kc.loadFromCluster();
		return { kc, clusterName: opts.clusterName ?? "in-cluster" };
	}
	if (!opts.kubeconfigPath) {
		throw new Error(
			"K8sRuntime needs an explicit target: pass inCluster: true or kubeconfigPath. It never falls back to the ambient kubeconfig or current-context.",
		);
	}
	const path = isAbsolute(opts.kubeconfigPath) ? opts.kubeconfigPath : resolve(opts.kubeconfigPath);
	if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
		throw new Error(`kubeconfig not found: ${path}`);
	}
	kc.loadFromFile(path);
	const contexts = kc.getContexts();
	if (contexts.length === 0) throw new Error(`kubeconfig ${path} defines no contexts`);

	let chosen = opts.context;
	if (chosen === undefined) {
		const only = contexts[0];
		if (contexts.length > 1 || !only) {
			throw new Error(
				`kubeconfig ${path} has ${contexts.length} contexts (${contexts.map((c) => c.name).join(", ")}); pass context explicitly`,
			);
		}
		chosen = only.name;
	}
	const context = contexts.find((c) => c.name === chosen);
	if (!context) {
		throw new Error(
			`context ${chosen} not found in ${path} (available: ${contexts.map((c) => c.name).join(", ")})`,
		);
	}
	kc.setCurrentContext(context.name);
	return { kc, clusterName: opts.clusterName ?? context.cluster };
}
