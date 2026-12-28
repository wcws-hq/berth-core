import { createHash } from "node:crypto";
import type {
	V1Container,
	V1Deployment,
	V1NetworkPolicy,
	V1PersistentVolumeClaim,
	V1Probe,
	V1Secret,
	V1Service,
	V1ServiceAccount,
	V1Volume,
	V1VolumeMount,
} from "@kubernetes/client-node";
import { LABELS } from "@wcws/runtime";
import {
	AppError,
	canonicalize,
	type DesiredWorkload,
	effectiveRunAs,
	type Health,
	K8S_NODEPORT_MAX,
	K8S_NODEPORT_MIN,
} from "@wcws/shared";
import {
	ANNOTATIONS,
	APP_CONTAINER,
	CANARY_LABEL,
	DEPLOYMENT_LABEL,
	labelSafe,
	objectLabels,
	objectNames,
	selectorLabels,
} from "../names";
import { configPodHash, configVolumes } from "./config";
import { namespaceOf, refOf } from "./ref";

type DeploymentStrategyType = "RollingUpdate" | "Recreate";

export type DeploymentOptions = {
	/** Deployment name: the workload name, or `<name>-blue|green|canary`. */
	name: string;
	replicas: number;
	strategy: DeploymentStrategyType;
	hasEnvSecret: boolean;
	hasPullSecret: boolean;
	progressDeadlineSeconds: number;
	/** Extra pod/Deployment labels (e.g. the canary marker). */
	extraLabels?: Record<string, string>;
};

const TMP_VOLUME = "wcws-internal-tmp";

/** True when two instances must never write the same volume at once; forces recreate semantics. */
export function hasVolumes(spec: DesiredWorkload["spec"]): boolean {
	return spec.volumes.length > 0;
}

export function buildServiceAccount(
	desired: DesiredWorkload,
	hasPullSecret: boolean,
): V1ServiceAccount {
	const ref = refOf(desired);
	return {
		apiVersion: "v1",
		kind: "ServiceAccount",
		metadata: {
			name: objectNames.primary(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		automountServiceAccountToken: false,
		...(hasPullSecret ? { imagePullSecrets: [{ name: objectNames.pullSecret(ref) }] } : {}),
	};
}

export function buildEnvSecret(desired: DesiredWorkload): V1Secret {
	const ref = refOf(desired);
	return {
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: objectNames.envSecret(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		type: "Opaque",
		data: Object.fromEntries(
			Object.entries(desired.secrets).map(([k, v]) => [
				k,
				Buffer.from(v, "utf8").toString("base64"),
			]),
		),
	};
}

export function buildPullSecret(desired: DesiredWorkload): V1Secret | undefined {
	const auth = desired.pullAuth;
	if (!auth) return undefined;
	const ref = refOf(desired);
	const token = Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64");
	const config = {
		auths: { [auth.server]: { username: auth.username, password: auth.password, auth: token } },
	};
	return {
		apiVersion: "v1",
		kind: "Secret",
		metadata: {
			name: objectNames.pullSecret(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		type: "kubernetes.io/dockerconfigjson",
		data: { ".dockerconfigjson": Buffer.from(JSON.stringify(config), "utf8").toString("base64") },
	};
}

export function buildPvcs(desired: DesiredWorkload): V1PersistentVolumeClaim[] {
	const ref = refOf(desired);
	return desired.spec.volumes.map((v) => ({
		apiVersion: "v1",
		kind: "PersistentVolumeClaim",
		metadata: {
			name: objectNames.pvc(ref, v.name),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: {
			accessModes: ["ReadWriteOnce"],
			resources: { requests: { storage: `${v.sizeGiB}Gi` } },
		},
	}));
}

export function buildService(
	desired: DesiredWorkload,
	deploymentName: string,
): V1Service | undefined {
	const ref = refOf(desired);
	if (desired.spec.ports.length === 0) return undefined;
	return {
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name: objectNames.primary(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: {
			type: "ClusterIP",
			selector: selectorLabels(ref, deploymentName),
			ports: servicePorts(desired),
		},
	};
}

/**
 * Service that fronts exactly the canary pods, used as one leg of the weighted TraefikService. Named after the
 * revision and marked with the canary label, so it is found (and removed) without knowing the revision.
 */
export function buildCanaryService(desired: DesiredWorkload): V1Service | undefined {
	const ref = refOf(desired);
	if (desired.spec.ports.length === 0) return undefined;
	return {
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name: objectNames.canaryService(ref, desired.revisionId),
			namespace: namespaceOf(ref),
			labels: { ...objectLabels(ref), [CANARY_LABEL]: "true" },
		},
		spec: {
			type: "ClusterIP",
			selector: selectorLabels(ref, objectNames.canary(ref)),
			ports: servicePorts(desired),
		},
	};
}

/**
 * On Kubernetes `hostPort` is the NodePort, 1:1. A NodePort listens on every node interface, so it is only
 * rendered when the organization allows publishing on all interfaces, and the port must lie in the NodePort range.
 */
function publishedPorts(desired: DesiredWorkload) {
	const published = desired.spec.ports.flatMap((p) =>
		p.publish ? [{ port: p, publish: p.publish }] : [],
	);
	if (published.length === 0) return [];
	if (!desired.publishPolicy.allowPublishedPorts) {
		throw new AppError("BAD_REQUEST", "published ports are not allowed by the organization policy");
	}
	if (!desired.publishPolicy.allowAllInterfaces) {
		throw new AppError(
			"BAD_REQUEST",
			"a published port is a NodePort on every node interface; the organization policy must allow publishing on all interfaces",
		);
	}
	return published.map(({ port, publish }) => {
		if (publish.hostPort < K8S_NODEPORT_MIN || publish.hostPort > K8S_NODEPORT_MAX) {
			throw new AppError(
				"BAD_REQUEST",
				`published port ${publish.hostPort} is outside the NodePort range ${K8S_NODEPORT_MIN}-${K8S_NODEPORT_MAX}; on Kubernetes the host port is used as the NodePort`,
			);
		}
		return {
			name: `${port.protocol}-${port.container}`,
			port: port.container,
			targetPort: port.container,
			nodePort: publish.hostPort,
			protocol: port.protocol.toUpperCase(),
		};
	});
}

/** NodePort Service next to the primary one, selecting the same (active) pods. */
export function buildPublishedService(
	desired: DesiredWorkload,
	deploymentName: string,
): V1Service | undefined {
	const ports = publishedPorts(desired);
	if (ports.length === 0) return undefined;
	const ref = refOf(desired);
	return {
		apiVersion: "v1",
		kind: "Service",
		metadata: {
			name: objectNames.published(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: {
			type: "NodePort",
			selector: selectorLabels(ref, deploymentName),
			ports,
		},
	};
}

/** The namespace denies ingress by default; this admits traffic from anywhere to the published ports only. */
export function buildPublishedPolicy(desired: DesiredWorkload): V1NetworkPolicy | undefined {
	const ports = publishedPorts(desired);
	if (ports.length === 0) return undefined;
	const ref = refOf(desired);
	return {
		apiVersion: "networking.k8s.io/v1",
		kind: "NetworkPolicy",
		metadata: {
			name: objectNames.published(ref),
			namespace: namespaceOf(ref),
			labels: objectLabels(ref),
		},
		spec: {
			podSelector: { matchLabels: { [LABELS.workloadId]: labelSafe(ref.workloadId) } },
			policyTypes: ["Ingress"],
			ingress: [{ ports: ports.map((p) => ({ protocol: p.protocol, port: p.port })) }],
		},
	};
}

function servicePorts(desired: DesiredWorkload) {
	return desired.spec.ports.map((p) => ({
		name: `${p.protocol}-${p.container}`,
		port: p.container,
		targetPort: p.container,
		protocol: p.protocol.toUpperCase(),
	}));
}

function secretHash(secrets: Record<string, string>): string {
	return createHash("sha256").update(canonicalize(secrets)).digest("hex").slice(0, 16);
}

function probeBase(health: Health) {
	return {
		periodSeconds: health.intervalSec,
		timeoutSeconds: health.timeoutSec,
		failureThreshold: health.retries,
		successThreshold: 1,
	};
}

function probeHandler(health: Health): Pick<V1Probe, "httpGet" | "tcpSocket" | "exec"> {
	switch (health.type) {
		case "http":
			return { httpGet: { path: health.path, port: health.port, scheme: "HTTP" } };
		case "tcp":
			return { tcpSocket: { port: health.port } };
		case "cmd":
			return { exec: { command: health.command } };
	}
}

/** Without a declared health check, a port that accepts TCP connections is the readiness signal. */
const DEFAULT_READINESS_PERIOD_SEC = 2;

/** Seconds a stopping pod keeps serving so the ingress can drop it from its pool before SIGTERM. */
const DRAIN_SLEEP_SEC = 5;

/**
 * spec.health maps to three probes: startup absorbs `startPeriodSec`, readiness gates traffic and
 * rollout success, liveness restarts a wedged container. With no health but a port, a TCP readiness
 * probe on the first port keeps the pod out of rotation until it actually listens.
 */
export function buildProbes(
	health: Health | undefined,
	firstPort?: number,
): Pick<V1Container, "readinessProbe" | "livenessProbe" | "startupProbe"> {
	if (!health) {
		if (firstPort === undefined) return {};
		return {
			readinessProbe: {
				tcpSocket: { port: firstPort },
				periodSeconds: DEFAULT_READINESS_PERIOD_SEC,
				timeoutSeconds: 2,
				failureThreshold: 3,
				successThreshold: 1,
			},
		};
	}
	const handler = probeHandler(health);
	const base = probeBase(health);
	return {
		startupProbe: {
			...handler,
			...base,
			failureThreshold: Math.ceil(health.startPeriodSec / health.intervalSec) + health.retries,
		},
		readinessProbe: { ...handler, ...base },
		livenessProbe: { ...handler, ...base },
	};
}

function containerResources(spec: DesiredWorkload["spec"]): V1Container["resources"] {
	const { cpuMillis, memoryMiB } = spec.resources;
	return {
		requests: { cpu: `${Math.max(25, Math.ceil(cpuMillis / 4))}m`, memory: `${memoryMiB}Mi` },
		limits: { cpu: `${cpuMillis}m`, memory: `${memoryMiB}Mi` },
	};
}

export function buildDeployment(desired: DesiredWorkload, opts: DeploymentOptions): V1Deployment {
	const ref = refOf(desired);
	const { spec } = desired;
	const sec = spec.security;
	const run = effectiveRunAs(spec);
	const volumes = hasVolumes(spec);
	const configHash = configPodHash(spec.configMounts);
	const labels = {
		...objectLabels(ref, desired.revisionId),
		[DEPLOYMENT_LABEL]: opts.name,
		...opts.extraLabels,
	};

	const mounts: V1VolumeMount[] = spec.volumes.map((v) => ({
		name: v.name,
		mountPath: v.mountPath,
	}));
	const podVolumes: V1Volume[] = spec.volumes.map((v) => ({
		name: v.name,
		persistentVolumeClaim: { claimName: objectNames.pvc(ref, v.name) },
	}));
	// A read-only root filesystem breaks most runtimes without a scratch /tmp.
	if (sec.readOnlyRootFilesystem && !spec.volumes.some((v) => v.mountPath === "/tmp")) {
		mounts.push({ name: TMP_VOLUME, mountPath: "/tmp" });
		podVolumes.push({ name: TMP_VOLUME, emptyDir: { sizeLimit: "128Mi" } });
	}

	const config = configVolumes(desired);
	mounts.push(...config.mounts);
	podVolumes.push(...config.volumes);

	// envFrom loses against env, so secrets win by removing the same key from plain env.
	const env = Object.entries(spec.env)
		.filter(([k]) => !(k in desired.secrets))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, value]) => ({ name, value }));

	const container: V1Container = {
		name: APP_CONTAINER,
		image: desired.image,
		imagePullPolicy: "IfNotPresent",
		...(spec.command ? { command: spec.command } : {}),
		...(spec.args ? { args: spec.args } : {}),
		...(spec.workdir ? { workingDir: spec.workdir } : {}),
		env,
		...(opts.hasEnvSecret
			? { envFrom: [{ secretRef: { name: objectNames.envSecret(ref) } }] }
			: {}),
		ports: spec.ports.map((p) => ({
			containerPort: p.container,
			protocol: p.protocol.toUpperCase(),
		})),
		resources: containerResources(spec),
		volumeMounts: mounts,
		...buildProbes(spec.health, spec.ports[0]?.container),
		// Native sleep action: works in scratch images that have no `sleep` binary.
		...(spec.ports.length > 0
			? { lifecycle: { preStop: { sleep: { seconds: DRAIN_SLEEP_SEC } } } }
			: {}),
		securityContext: {
			allowPrivilegeEscalation: false,
			privileged: false,
			readOnlyRootFilesystem: sec.readOnlyRootFilesystem,
			runAsNonRoot: run.uid !== 0,
			runAsUser: run.uid,
			runAsGroup: run.gid,
			capabilities: {
				drop: ["ALL"],
				...(sec.capabilitiesAdd.length > 0 ? { add: [...sec.capabilitiesAdd] } : {}),
			},
			seccompProfile: { type: "RuntimeDefault" },
		},
	};

	return {
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: {
			name: opts.name,
			namespace: namespaceOf(ref),
			labels,
			annotations: {
				[ANNOTATIONS.revisionId]: desired.revisionId,
				[ANNOTATIONS.podSecurityEnforce]: desired.podSecurityEnforce,
				[ANNOTATIONS.desiredReplicas]: String(spec.replicas),
				[ANNOTATIONS.strategy]: spec.strategy.type,
			},
		},
		spec: {
			replicas: opts.replicas,
			revisionHistoryLimit: 5,
			progressDeadlineSeconds: opts.progressDeadlineSeconds,
			// Without a health check "running for 5 s" is the success criterion.
			minReadySeconds: spec.health ? 0 : 5,
			selector: { matchLabels: selectorLabels(ref, opts.name) },
			strategy:
				opts.strategy === "Recreate"
					? { type: "Recreate" }
					: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
			template: {
				metadata: {
					labels,
					annotations: {
						[ANNOTATIONS.secretHash]: secretHash(desired.secrets),
						...(configHash ? { [ANNOTATIONS.configHash]: configHash } : {}),
					},
				},
				spec: {
					serviceAccountName: objectNames.primary(ref),
					automountServiceAccountToken: false,
					enableServiceLinks: false,
					...(spec.hostname ? { hostname: spec.hostname } : {}),
					terminationGracePeriodSeconds: 30 + DRAIN_SLEEP_SEC,
					...(opts.hasPullSecret
						? { imagePullSecrets: [{ name: objectNames.pullSecret(ref) }] }
						: {}),
					securityContext: {
						runAsNonRoot: run.uid !== 0,
						runAsUser: run.uid,
						runAsGroup: run.gid,
						// Config files are group readable only, so the group must own them.
						...(volumes || configHash ? { fsGroup: run.gid } : {}),
						seccompProfile: { type: "RuntimeDefault" },
					},
					containers: [container],
					volumes: podVolumes,
				},
			},
		},
	};
}
