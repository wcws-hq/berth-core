import type { KubeConfig } from "@kubernetes/client-node";
import type { KubeApi } from "./api";
import type { ScopeConfig } from "./manifests/scope";

type RuntimeConfig = ScopeConfig & {
	/** Upper bound for a single rollout (pull, start, become ready). */
	rolloutTimeoutSec: number;
	/** Poll interval while waiting on the cluster. */
	pollMs: number;
	/** Traefik ACME resolver discovered by `prepare`; absent means TLS uses Traefik's default certificate. */
	certResolver?: string;
};

export type Ctx = {
	kc: KubeConfig;
	api: KubeApi;
	cfg: RuntimeConfig;
	clusterName: string;
};

export type Progress = (message: string) => void;
