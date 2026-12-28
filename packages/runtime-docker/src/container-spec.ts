import { createHash } from "node:crypto";
import {
	containerName,
	type ImportJobSpec,
	LABELS,
	labelsFor,
	scopeName,
	volumeName,
} from "@wcws/runtime";
import {
	canonicalize,
	type DesiredWorkload,
	type Domain,
	effectiveBindAddress,
	effectiveRedirects,
	effectiveRunAs,
	HealthSchema,
	IMPORT_DUMP_DIR,
	IMPORT_WORK_DIR,
	isScalable,
	type WorkloadRef,
	wakeReplicas,
} from "@wcws/shared";
import type Docker from "dockerode";
import { z } from "zod";
import { certificateFiles } from "./certs";
import { configVolumes } from "./config-volumes";
import {
	COMPONENTS,
	DOCKER_LABELS,
	LOG_MAX_FILES,
	LOG_MAX_SIZE,
	MIB,
	WORKLOAD_PIDS_LIMIT,
} from "./constants";
import { reservedLabelDefaults } from "./labels";
import type { RoutingExtras } from "./traefik";

/** What the routing label carries, enough to rebuild the proxy configuration without the desired workload. */
export type WorkloadRouting = { domains: Domain[] } & RoutingExtras;

/** What the `wcws.io/scaling` label carries: the health check and the wake settings, so a node can scale without a spec. */
export const ScalingLabelSchema = z.strictObject({
	health: HealthSchema.optional(),
	sleep: z
		.strictObject({
			wakeReplicas: z.number().int().min(1).max(50),
			wakeTimeoutSec: z.number().int().min(1).max(600),
		})
		.optional(),
});
export type ScalingLabel = z.infer<typeof ScalingLabelSchema>;

/** The label of a workload that autoscales or sleeps; no label for every other workload, so theirs are unchanged. */
function scalingLabels(spec: DesiredWorkload["spec"]): Record<string, string> {
	const scaling = spec.scaling;
	if (!isScalable(scaling)) return {};
	const label: ScalingLabel = {
		...(spec.health ? { health: spec.health } : {}),
		...(scaling.sleep.enabled && isRouted(spec)
			? {
					sleep: {
						wakeReplicas: wakeReplicas(scaling, spec.replicas),
						wakeTimeoutSec: scaling.sleep.wakeTimeoutSec,
					},
				}
			: {}),
	};
	return { [DOCKER_LABELS.scaling]: JSON.stringify(label) };
}

export function refOf(desired: DesiredWorkload): WorkloadRef {
	return {
		workloadId: desired.workloadId,
		orgSlug: desired.orgSlug,
		projectSlug: desired.projectSlug,
		environmentSlug: desired.environmentSlug,
		name: desired.name,
	};
}

/** True when the workload must be reachable through the edge proxy. */
export function isRouted(spec: Pick<DesiredWorkload["spec"], "exposure" | "domains">): boolean {
	return spec.exposure === "public" && spec.domains.length > 0;
}

/** True when any port is published on the node. */
export function hasPublishedPorts(spec: Pick<DesiredWorkload["spec"], "ports">): boolean {
	return spec.ports.some((p) => p.publish !== undefined);
}

/**
 * Redirect rules, basic auth hashes and certificate paths of a routed workload. Empty for a workload
 * without those features, so its label and config hash are what they were before they existed.
 */
export function routingExtras(desired: DesiredWorkload): RoutingExtras {
	const { spec } = desired;
	if (!isRouted(spec)) return {};
	const extras: RoutingExtras = {};
	if (spec.redirects.length > 0 || spec.wwwRedirect !== "none") {
		extras.redirects = effectiveRedirects(spec);
	}
	if (desired.basicAuth) extras.basicAuth = { users: desired.basicAuth.users };
	const files: NonNullable<RoutingExtras["certificates"]> = {};
	for (const d of spec.domains) {
		if (d.certificateId === undefined) continue;
		const cert = desired.certificates.find((c) => c.id === d.certificateId);
		if (cert) files[cert.id] = certificateFiles(refOf(desired), cert);
	}
	if (Object.keys(files).length > 0) extras.certificates = files;
	const resolvers: NonNullable<RoutingExtras["dnsResolvers"]> = {};
	for (const d of spec.domains) {
		if (d.dnsProviderId === undefined) continue;
		const resolver = desired.dnsResolvers.find((r) => r.providerId === d.dnsProviderId);
		if (resolver) resolvers[resolver.providerId] = resolver.kind;
	}
	if (Object.keys(resolvers).length > 0) extras.dnsResolvers = resolvers;
	return extras;
}

/**
 * Strict HostConfig for a user workload. Every security control is explicit instead of
 * relying on engine defaults: capabilities are dropped before the allowed ones are added back,
 * privilege escalation is blocked, and only named volumes can be mounted.
 */
export function buildHostConfig(desired: DesiredWorkload): Docker.HostConfig {
	const { spec } = desired;
	const ref = refOf(desired);
	const mountPaths = new Set(spec.volumes.map((v) => v.mountPath));
	return {
		NetworkMode: scopeName(ref),
		Privileged: false,
		PublishAllPorts: false,
		CapDrop: ["ALL"],
		...(spec.security.capabilitiesAdd.length > 0
			? { CapAdd: [...spec.security.capabilitiesAdd] }
			: {}),
		SecurityOpt: ["no-new-privileges:true"],
		ReadonlyRootfs: spec.security.readOnlyRootFilesystem,
		...(spec.security.readOnlyRootFilesystem && !mountPaths.has("/tmp")
			? { Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=64m" } }
			: {}),
		PidsLimit: WORKLOAD_PIDS_LIMIT,
		Memory: spec.resources.memoryMiB * MIB,
		// Same value as Memory disables swap so the memory limit is a real ceiling.
		MemorySwap: spec.resources.memoryMiB * MIB,
		NanoCpus: spec.resources.cpuMillis * 1_000_000,
		RestartPolicy: { Name: spec.restartPolicy },
		...(spec.ulimits.length > 0
			? { Ulimits: spec.ulimits.map((u) => ({ Name: u.name, Soft: u.soft, Hard: u.hard })) }
			: {}),
		LogConfig: {
			Type: "json-file",
			Config: { "max-size": LOG_MAX_SIZE, "max-file": LOG_MAX_FILES },
		},
		...publishBindings(spec.ports),
		Mounts: [
			...spec.volumes.map((v) => ({
				Type: "volume" as const,
				Source: volumeName(ref, v.name),
				Target: v.mountPath,
				ReadOnly: false,
			})),
			// Config files are never writable by the workload.
			...configVolumes(desired, ref).map((v) => ({
				Type: "volume" as const,
				Source: v.name,
				Target: v.mountPath,
				ReadOnly: true,
			})),
		],
	};
}

function publishBindings(
	ports: DesiredWorkload["spec"]["ports"],
): Pick<Docker.HostConfig, "PortBindings"> {
	const bindings: NonNullable<Docker.HostConfig["PortBindings"]> = {};
	for (const p of ports) {
		if (!p.publish) continue;
		bindings[`${p.container}/${p.protocol}`] = [
			{ HostIp: effectiveBindAddress(p.publish), HostPort: String(p.publish.hostPort) },
		];
	}
	return Object.keys(bindings).length > 0 ? { PortBindings: bindings } : {};
}

function buildHealthcheck(
	health: DesiredWorkload["spec"]["health"],
): Docker.HealthConfig | undefined {
	// Only `cmd` can run inside an arbitrary image without extra tooling. http and tcp checks are
	// run by probe containers during rollouts.
	if (health?.type !== "cmd") return undefined;
	const ns = (sec: number) => sec * 1_000_000_000;
	return {
		Test: ["CMD", ...health.command],
		Interval: ns(health.intervalSec),
		Timeout: ns(health.timeoutSec),
		Retries: health.retries,
		StartPeriod: ns(health.startPeriodSec),
	};
}

type ContainerTemplate = Omit<Docker.ContainerCreateOptions, "name" | "Labels">;

function buildTemplate(desired: DesiredWorkload): ContainerTemplate {
	const { spec } = desired;
	const env = { ...spec.env, ...desired.secrets };
	const healthcheck = buildHealthcheck(spec.health);
	const run = effectiveRunAs(spec);
	return {
		Image: desired.image,
		User: `${run.uid}:${run.gid}`,
		...(spec.hostname ? { Hostname: spec.hostname } : {}),
		Env: Object.keys(env)
			.sort()
			.map((k) => `${k}=${env[k]}`),
		...(spec.command ? { Entrypoint: spec.command } : {}),
		...(spec.args ? { Cmd: spec.args } : {}),
		...(spec.workdir ? { WorkingDir: spec.workdir } : {}),
		ExposedPorts: Object.fromEntries(spec.ports.map((p) => [`${p.container}/${p.protocol}`, {}])),
		...(healthcheck ? { Healthcheck: healthcheck } : {}),
		HostConfig: buildHostConfig(desired),
	};
}

/** Identical for every replica of a revision; changes whenever anything that affects the container changes. */
export function workloadConfigHash(desired: DesiredWorkload): string {
	const template = buildTemplate(desired);
	const extras = routingExtras(desired);
	// Routing data is not part of the container, but a rotated certificate or changed credentials must not
	// leave containers with a stale routing label, so it counts as configuration. So do the extra networks, which
	// are joined after the container is created and so are not in the create options.
	const additions = {
		...(Object.keys(extras).length > 0 ? { routing: extras } : {}),
		...(desired.spec.extraNetworks.length > 0
			? { extraNetworks: [...desired.spec.extraNetworks].sort() }
			: {}),
	};
	const material = Object.keys(additions).length > 0 ? { template, ...additions } : template;
	return createHash("sha256").update(canonicalize(material)).digest("hex").slice(0, 16);
}

function routingLabel(desired: DesiredWorkload): string {
	return JSON.stringify({
		domains: desired.spec.domains,
		...routingExtras(desired),
	} satisfies WorkloadRouting);
}

/** Full create payload for one replica. */
export function buildContainerOptions(
	desired: DesiredWorkload,
	replica: number,
): Docker.ContainerCreateOptions {
	const ref = refOf(desired);
	const template = buildTemplate(desired);
	return {
		...template,
		name: containerName(ref, desired.revisionId, replica),
		Labels: {
			...reservedLabelDefaults(),
			...labelsFor(ref, desired.revisionId),
			[LABELS.replica]: String(replica),
			[DOCKER_LABELS.component]: COMPONENTS.workload,
			[DOCKER_LABELS.configHash]: workloadConfigHash(desired),
			[DOCKER_LABELS.desiredReplicas]: String(desired.spec.replicas),
			[DOCKER_LABELS.routing]: isRouted(desired.spec) ? routingLabel(desired) : "",
			...scalingLabels(desired.spec),
		},
	};
}

/**
 * Create payload of a release container: the workload's image, environment, user, network, limits and read-write
 * named volumes, run once with `command` as its entrypoint. No published ports, no health check, no restart policy,
 * and no config files. It carries the job label and none of the workload labels, so a rollout, a status call or a
 * restart never mistakes it for a replica, and the startup sweep removes one a crash left behind.
 */
export function buildReleaseContainerOptions(
	desired: DesiredWorkload,
	command: readonly string[],
	name: string,
): Docker.ContainerCreateOptions {
	const ref = refOf(desired);
	const { Healthcheck: _health, ExposedPorts: _ports, ...template } = buildTemplate(desired);
	const { PortBindings: _bindings, ...host } = buildHostConfig(desired);
	return {
		...template,
		name,
		Entrypoint: [...command],
		Cmd: [],
		Labels: {
			...reservedLabelDefaults(),
			[LABELS.managed]: "true",
			[DOCKER_LABELS.component]: COMPONENTS.job,
		},
		HostConfig: {
			...host,
			RestartPolicy: { Name: "no" },
			Mounts: desired.spec.volumes.map((v) => ({
				Type: "volume" as const,
				Source: volumeName(ref, v.name),
				Target: v.mountPath,
				ReadOnly: false,
			})),
		},
	};
}

/** User and group the import containers run as, and own the job's work volume. The official database images use it too. */
export const IMPORT_UID = 999;
export const IMPORT_GID = 999;

/** Memory the job's `/tmp` may use: scratch files such as the generated client configuration. */
const IMPORT_TMP_SIZE = "rw,noexec,nosuid,nodev,size=64m";

/** Name of the volume a job writes its safety backup to. The job id is validated by the protocol schema. */
export function importVolumeName(jobId: string): string {
	return `wcws-import-${jobId}`;
}

/** Name of the volume that holds the dump file of an import from an upload. The id is validated by the protocol schema. */
export function dumpVolumeName(volumeId: string): string {
	return `wcws-import-dump-${volumeId}`;
}

/**
 * Create payload of one database import phase: the client image with the job's environment, run once with `command`
 * as its entrypoint, on the target's environment network. Everything is locked down: no capabilities, no new
 * privileges, read-only root filesystem with a small scratch `/tmp`, no published ports and no restart policy. The
 * only writable mount is the job's own volume at `/work`, and only when the phase needs it; a dump file is mounted
 * read-only. It carries the job label and none of the workload labels, so a rollout, a status call or a restart
 * never mistakes it for a replica.
 */
export function buildImportContainerOptions(
	spec: ImportJobSpec,
	name: string,
): Docker.ContainerCreateOptions {
	const env: Record<string, string> = { ...spec.env, HOME: "/tmp" };
	return {
		name,
		Image: spec.image,
		User: `${IMPORT_UID}:${IMPORT_GID}`,
		Env: Object.keys(env)
			.sort()
			.map((k) => `${k}=${env[k]}`),
		Entrypoint: [...spec.command],
		Cmd: [],
		WorkingDir: "/tmp",
		Labels: {
			...reservedLabelDefaults(),
			[LABELS.managed]: "true",
			[DOCKER_LABELS.component]: COMPONENTS.job,
			[DOCKER_LABELS.jobId]: spec.jobId,
			[DOCKER_LABELS.jobPhase]: spec.phase,
		},
		HostConfig: {
			NetworkMode: scopeName(spec.ref),
			Privileged: false,
			PublishAllPorts: false,
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges:true"],
			ReadonlyRootfs: true,
			Tmpfs: { "/tmp": IMPORT_TMP_SIZE },
			PidsLimit: WORKLOAD_PIDS_LIMIT,
			Memory: spec.memoryMiB * MIB,
			MemorySwap: spec.memoryMiB * MIB,
			NanoCpus: 1_000_000_000,
			RestartPolicy: { Name: "no" },
			ExtraHosts: [...spec.extraHosts],
			LogConfig: {
				Type: "json-file",
				Config: { "max-size": LOG_MAX_SIZE, "max-file": LOG_MAX_FILES },
			},
			Mounts: [
				...(spec.workVolume
					? [
							{
								Type: "volume" as const,
								Source: importVolumeName(spec.jobId),
								Target: IMPORT_WORK_DIR,
								ReadOnly: false,
							},
						]
					: []),
				...(spec.dump
					? [
							{
								Type: "volume" as const,
								Source: dumpVolumeName(spec.dump.volumeId),
								Target: IMPORT_DUMP_DIR,
								ReadOnly: true,
							},
						]
					: []),
			],
		},
	};
}

export function volumeLabels(desired: DesiredWorkload, volume: string): Record<string, string> {
	return { ...labelsFor(refOf(desired)), "wcws.io/volume": volume };
}
