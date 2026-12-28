import type { Readable } from "node:stream";
import { getLogger } from "@wcws/logger";
import type {
	ApplyHooks,
	ExecSession,
	ExecStream,
	IngressOptions,
	LogChunk,
	Runtime,
	VolumeRestoreOptions,
	VolumeTarget,
	WorkloadMetric,
} from "@wcws/runtime";
import {
	AppError,
	type DesiredWorkload,
	type ImportJobResult,
	type NodeInfo,
	type NodeResources,
	type PruneResult,
	type ReleaseResult,
	type WorkloadContainer,
	type WorkloadRef,
	type WorkloadStatus,
} from "@wcws/shared";
import { streamAccessLog } from "./accesslog";
import { KubeApi } from "./api";
import { abortCanary, promoteCanary, setCanaryWeight } from "./canary";
import { type K8sRuntimeOptions, loadKubeConfig } from "./client";
import type { Ctx } from "./context";
import { applyWorkload } from "./deploy";
import { TRAEFIK_API } from "./ensure";
import { openExec, openExecStream } from "./exec";
import { removeWorkload, restartWorkload, scaleWorkload, stopWorkload } from "./lifecycle";
import { streamLogs } from "./logs";
import { DEFAULT_INGRESS_POD_LABELS, DEFAULT_SCOPE_QUOTA } from "./manifests/scope";
import { aggregateMetrics } from "./metrics";
import { parseQuantity } from "./quantity";
import { summarizeResources } from "./resources";
import { workloadStatus } from "./status";
import { archiveVolume, restoreVolume } from "./volumes";

const log = getLogger("runtime-k8s");

const DEFAULT_INGRESS_NAMESPACE = "wcws-ingress";
const MIB = 1024 * 1024;

export class K8sRuntime implements Runtime {
	readonly kind = "kubernetes" as const;
	private constructor(
		private readonly ctx: Ctx,
		private readonly kubernetesVersion: string,
	) {}

	/** Connects to the cluster named by `opts` (never the ambient kubeconfig) and checks it answers. */
	static async create(opts: K8sRuntimeOptions): Promise<K8sRuntime> {
		const { kc, clusterName } = loadKubeConfig(opts);
		const api = new KubeApi(kc);
		const version = await api.version();
		const ctx: Ctx = {
			kc,
			api,
			clusterName,
			cfg: {
				ingressNamespace: opts.ingressNamespace ?? DEFAULT_INGRESS_NAMESPACE,
				ingressPodLabels: DEFAULT_INGRESS_POD_LABELS,
				quota: { ...DEFAULT_SCOPE_QUOTA, ...opts.quota },
				rolloutTimeoutSec: opts.rolloutTimeoutSec ?? 300,
				pollMs: opts.pollMs ?? 1500,
			},
		};
		log.info(
			{ cluster: clusterName, version: version.gitVersion },
			"connected to kubernetes cluster",
		);
		return new K8sRuntime(ctx, version.gitVersion);
	}

	async info(): Promise<NodeInfo> {
		const nodes = await this.ctx.api.list("Node");
		let cpus = 0;
		let memory = 0;
		for (const n of nodes) {
			cpus += parseQuantity(n.status?.allocatable?.cpu ?? "0");
			memory += parseQuantity(n.status?.allocatable?.memory ?? "0");
		}
		const first = nodes[0]?.status?.nodeInfo;
		return {
			hostname: this.ctx.clusterName,
			os: first?.operatingSystem ?? "linux",
			arch: first?.architecture ?? "unknown",
			cpus: Math.floor(cpus),
			memoryMiB: Math.floor(memory / MIB),
			runtimeVersion: `kubernetes ${this.kubernetesVersion}`,
			clusterName: this.ctx.clusterName,
			kubernetesVersion: this.kubernetesVersion,
		};
	}

	/**
	 * Traefik is installed out of band (Helm), because the agent's ServiceAccount cannot and should not
	 * create cluster-wide controllers. This verifies it is in place and discovers its ACME resolver.
	 */
	async prepare(_ingress: IngressOptions): Promise<void> {
		const { api, cfg } = this.ctx;
		const ns = cfg.ingressNamespace;
		const controllers = await api.list("Deployment", {
			namespace: ns,
			labelSelector: Object.entries(cfg.ingressPodLabels)
				.map(([k, v]) => `${k}=${v}`)
				.join(","),
		});
		const controller = controllers[0];
		if (!controller) {
			throw new Error(
				`Traefik is not installed in namespace ${ns}. Install it with Helm (the dev cluster does this in scripts/kind-up.sh) and retry.`,
			);
		}
		if ((controller.status?.availableReplicas ?? 0) < 1) {
			throw new Error(`Traefik in namespace ${ns} has no available replicas yet`);
		}
		if (!(await api.get("IngressClass", "traefik"))) {
			throw new Error(
				"IngressClass traefik is missing; reinstall Traefik with ingressClass.enabled=true",
			);
		}
		if (!(await api.hasApi(TRAEFIK_API))) {
			throw new Error(
				`Traefik CRDs (${TRAEFIK_API}) are missing; install the chart with CRDs enabled`,
			);
		}
		const args = controller.spec?.template.spec?.containers.flatMap((c) => c.args ?? []) ?? [];
		const resolver = args
			.map((a) => /^--certificatesresolvers\.([^.=]+)\./.exec(a)?.[1])
			.find((name): name is string => name !== undefined);
		cfg.certResolver = resolver;
		log.info({ namespace: ns, certResolver: resolver ?? null }, "ingress controller verified");
	}

	apply(desired: DesiredWorkload, hooks: ApplyHooks): Promise<WorkloadStatus> {
		return applyWorkload(this.ctx, desired, hooks);
	}

	canarySetWeight(ref: WorkloadRef, percent: number): Promise<WorkloadStatus> {
		return setCanaryWeight(this.ctx, ref, percent);
	}

	canaryPromote(ref: WorkloadRef, hooks: ApplyHooks): Promise<WorkloadStatus> {
		return promoteCanary(this.ctx, ref, hooks);
	}

	canaryAbort(ref: WorkloadRef): Promise<WorkloadStatus> {
		return abortCanary(this.ctx, ref);
	}

	async scale(ref: WorkloadRef, replicas: number, hooks: ApplyHooks): Promise<WorkloadStatus> {
		await scaleWorkload(this.ctx, ref, replicas, hooks);
		return workloadStatus(this.ctx, ref);
	}

	remove(ref: WorkloadRef, opts: { purgeVolumes: boolean }): Promise<void> {
		return removeWorkload(this.ctx, ref, opts);
	}

	restart(ref: WorkloadRef): Promise<void> {
		return restartWorkload(this.ctx, ref);
	}

	stop(ref: WorkloadRef): Promise<void> {
		return stopWorkload(this.ctx, ref);
	}

	status(refs: WorkloadRef[]): Promise<WorkloadStatus[]> {
		return Promise.all(refs.map((ref) => workloadStatus(this.ctx, ref)));
	}

	logs(
		ref: WorkloadRef,
		opts: { tail: number; follow: boolean; signal: AbortSignal },
	): AsyncIterable<LogChunk> {
		return streamLogs(this.ctx, ref, opts);
	}

	/** Pods are merged by `logs`; the viewer has no single container to pick on a cluster. */
	async containers(): Promise<WorkloadContainer[]> {
		return [];
	}

	exec(
		ref: WorkloadRef,
		command: string[],
		opts: { cols: number; rows: number },
	): Promise<ExecSession> {
		return openExec(this.ctx, ref, command, opts);
	}

	execStream(
		ref: WorkloadRef,
		command: string[],
		opts?: { stdin?: Readable | Buffer; env?: Record<string, string> },
	): Promise<ExecStream> {
		return openExecStream(this.ctx, ref, command, opts);
	}

	async release(): Promise<ReleaseResult> {
		throw new AppError(
			"BAD_REQUEST",
			"Release commands are not supported on Kubernetes nodes. Run the step as a Job or an init container of your own, or use a Docker node.",
		);
	}

	async importJob(): Promise<ImportJobResult> {
		throw new AppError(
			"BAD_REQUEST",
			"Database imports are not supported on Kubernetes nodes. Use a Docker node for the database you import into.",
		);
	}

	async cancelJob(): Promise<boolean> {
		return false;
	}

	resources(): Promise<NodeResources> {
		return summarizeResources(this.ctx);
	}

	async prune(): Promise<PruneResult> {
		throw new AppError(
			"BAD_REQUEST",
			"Cleanup is not supported on Kubernetes nodes. The cluster garbage-collects images and containers itself, and volume claims are removed with their workload.",
		);
	}

	volumeArchive(
		ref: WorkloadRef,
		volume: VolumeTarget,
		opts: { signal: AbortSignal },
	): Promise<Readable> {
		return archiveVolume(this.ctx, ref, volume, opts);
	}

	volumeRestore(
		ref: WorkloadRef,
		volume: VolumeTarget,
		tar: Readable,
		opts: VolumeRestoreOptions,
	): Promise<void> {
		return restoreVolume(this.ctx, ref, volume, tar, opts);
	}

	async metrics(): Promise<WorkloadMetric[]> {
		return aggregateMetrics(await this.ctx.api.podMetrics());
	}

	accessLog(opts: { signal: AbortSignal }): AsyncIterable<string> {
		return streamAccessLog(this.ctx, opts);
	}

	async ping(): Promise<void> {
		await this.ctx.api.version();
	}
}
