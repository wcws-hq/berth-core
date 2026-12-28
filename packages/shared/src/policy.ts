import { CONFIG_MOUNTS_MAX_BYTES } from "./config-mounts";
import { isLocalImage } from "./local-image";
import {
	ALL_INTERFACES_BIND_ADDRESS,
	effectiveBindAddress,
	LOOPBACK_BIND_ADDRESS,
	PRIVILEGED_PORT_LIMIT,
	publishConflicts,
	RESERVED_HOST_PORTS,
} from "./ports";
import { effectiveRedirects, findRedirectLoops, parseRedirectTarget } from "./routing";
import { effectiveRunAs, isReservedNetworkName } from "./runtime-options";
import { awakeFloor, effectiveMaxReplicas, isScalable, type Scaling } from "./scaling";
import type { DesiredWorkload, ServiceSpec } from "./spec";

export type Violation = {
	code: string;
	severity: "error" | "warn";
	path: string;
	message: string;
};

export type PolicyContext = {
	/** When set, images must come from one of these registry hosts. */
	allowedRegistries?: string[];
	maxReplicas?: number;
	/** Whether projects may opt into the weaker "baseline" pod security profile. */
	allowBaselineProfile?: boolean;
	blockLatestTag?: boolean;
	/** Whether services may publish ports on the node. Off unless the organization allows it. */
	allowPublishedPorts?: boolean;
	/** Whether a database import may read from a server on a private or loopback address. Cloud metadata addresses are refused either way. */
	allowPrivateImportSources?: boolean;
	/** Whether a published port may bind an address other than loopback. */
	allowPublishOnAllInterfaces?: boolean;
	/** Whether a published port may be below 1024. */
	allowPrivilegedHostPorts?: boolean;
	/** Whether a service may join Docker networks other than its environment network. Off unless the organization allows it. */
	allowExtraNetworks?: boolean;
	/** Per replica memory ceiling in MiB; unset means no limit. */
	maxMemoryMiB?: number;
	/** Per replica CPU ceiling in millicores; unset means no limit. */
	maxCpuMillis?: number;
	/** Most volumes one service may have; unset means no limit. */
	maxVolumes?: number;
	/** Largest size of one volume in GiB; unset means no limit. */
	maxVolumeGiB?: number;
};

/** The fields of a spec the policy reads. Fits both a stored service spec and the spec of a desired workload. */
type PolicySpec = Omit<DesiredWorkload["spec"], "configMounts"> & {
	configMounts: ReadonlyArray<{
		mountPath: string;
		files: ReadonlyArray<{ name: string; content?: string }>;
	}>;
};

/** Directories that hold the container engine socket or kernel and device interfaces. No volume or config file is mounted under them. */
export const FORBIDDEN_MOUNT_PREFIXES: readonly string[] = [
	"/var/run",
	"/run",
	"/proc",
	"/sys",
	"/dev",
	"/boot",
];
const FORBIDDEN_ENV_KEYS = new Set([
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DOCKER_HOST",
	"DOCKER_TLS_VERIFY",
]);
const SECRET_LIKE_KEY = /(PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE_KEY|API_KEY|ACCESS_KEY)/i;

export function imageRegistryHost(image: string): string {
	const first = image.split("/")[0] ?? "";
	const hasPath = image.includes("/");
	if (hasPath && (first.includes(".") || first.includes(":") || first === "localhost")) {
		return first;
	}
	return "docker.io";
}

const DOCKER_HUB_HOSTS = ["docker.io", "index.docker.io", "registry-1.docker.io"];

/** Canonical form of a registry host for equality checks: lowercase, Docker Hub aliases folded, default port dropped. */
export function normalizeRegistryHost(host: string): string {
	const lower = host.trim().toLowerCase().replace(/:443$/, "");
	return DOCKER_HUB_HOSTS.includes(lower) ? "docker.io" : lower;
}

/** Whether `host` (a registry row's host or a pull-auth server) is the registry the image lives on. */
export function registryMatchesImage(host: string, image: string): boolean {
	return normalizeRegistryHost(host) === normalizeRegistryHost(imageRegistryHost(image));
}

function imageHasPinnedTag(image: string): boolean {
	if (image.includes("@sha256:")) return true;
	const last = image.split("/").pop() ?? "";
	const tag = last.split(":")[1];
	return Boolean(tag) && tag !== "latest";
}

function isUnderPrefix(path: string, prefix: string): boolean {
	return path === prefix || path.startsWith(`${prefix}/`);
}

const err = (code: string, path: string, message: string): Violation => ({
	code,
	severity: "error",
	path,
	message,
});

/** Redirect rules: loops, duplicates, rules without a host to apply to, and a www redirect with nothing to do. */
function routingViolations(spec: PolicySpec): Violation[] {
	const out: Violation[] = [];
	spec.redirects.forEach((r, i) => {
		const target = parseRedirectTarget(r.toUrl);
		if (typeof target === "string") {
			out.push(
				err("REDIRECT_TARGET_INVALID", `redirects.${i}.toUrl`, `Redirect target ${target}.`),
			);
			return;
		}
		if (r.fromHost === undefined && spec.domains.length === 0) {
			out.push(
				err(
					"REDIRECT_NO_HOST",
					`redirects.${i}.fromHost`,
					"A redirect without a host applies to the service's domains, and the service has none. Set a host.",
				),
			);
		}
		if (r.preservePath && target.query !== null) {
			out.push(
				err(
					"REDIRECT_PRESERVE_QUERY",
					`redirects.${i}.preservePath`,
					"A redirect that keeps the request path cannot have a query string in its target.",
				),
			);
		}
	});
	const seen = new Map<string, number>();
	spec.redirects.forEach((r, i) => {
		const key = `${r.fromHost ?? "*"}|${r.fromPath ?? "/"}`;
		const first = seen.get(key);
		if (first !== undefined) {
			out.push(
				err(
					"REDIRECT_DUPLICATE",
					`redirects.${i}.fromHost`,
					`Redirect ${first + 1} already handles this host and path.`,
				),
			);
		} else seen.set(key, i);
	});
	const rules = effectiveRedirects(spec);
	const reported = new Set<string>();
	for (const index of findRedirectLoops(rules)) {
		const rule = rules[index];
		if (!rule) continue;
		const path = rule.origin === "www" ? "wwwRedirect" : `redirects.${rule.origin}.toUrl`;
		if (reported.has(path)) continue;
		reported.add(path);
		out.push(
			err(
				"REDIRECT_LOOP",
				path,
				`The redirect from ${rule.fromHost}${rule.fromPath} leads back to a URL that is redirected again, so browsers would loop.`,
			),
		);
	}
	if (spec.wwwRedirect !== "none" && !rules.some((r) => r.origin === "www")) {
		out.push({
			code: "WWW_REDIRECT_NOTHING_TO_DO",
			severity: "warn",
			path: "wwwRedirect",
			message:
				spec.wwwRedirect === "to-www"
					? "No domain starts with www., so there is no host to redirect to."
					: "Every domain already starts with www., so there is no host to redirect to.",
		});
	}
	return out;
}

/**
 * A traffic policy (`strategy.slo`) judges the canary by the requests the edge proxy serves, so it needs a public
 * domain, replicas to run and a workload that can run twice at once. Each rule names the field to change.
 */
function trafficPolicyViolations(spec: PolicySpec): Violation[] {
	const slo = spec.strategy.slo;
	if (slo === undefined) return [];
	const out: Violation[] = [];
	if (spec.strategy.type !== "canary") {
		out.push(
			err(
				"SLO_REQUIRES_CANARY",
				"strategy.slo",
				"A traffic policy is only valid for the canary strategy.",
			),
		);
	}
	if (spec.exposure !== "public" || spec.domains.length === 0) {
		out.push(
			err(
				"SLO_REQUIRES_DOMAIN",
				"strategy.slo",
				"A traffic policy judges real requests through the edge proxy. Add a public domain, or use the plain canary.",
			),
		);
	}
	if (spec.replicas < 1) {
		out.push(
			err(
				"SLO_REQUIRES_REPLICAS",
				"replicas",
				"A canary needs at least one replica to run next to the stable revision.",
			),
		);
	}
	if (spec.volumes.length > 0) {
		out.push(
			err(
				"SLO_VOLUMES",
				"strategy.slo",
				"A canary runs two revisions at once and they would share the volumes. Remove the volumes or use another strategy.",
			),
		);
	}
	if (spec.ports.some((p) => p.publish !== undefined)) {
		out.push(
			err(
				"SLO_PUBLISHED_PORTS",
				"strategy.slo",
				"A published host port can only be bound by one container, so the canary cannot run next to the stable revision.",
			),
		);
	}
	if (slo.requireHealthy && spec.health === undefined) {
		out.push({
			code: "SLO_NO_HEALTH_CHECK",
			severity: "warn",
			path: "health",
			message:
				"Without a health check the canary counts as healthy while its container runs. Add a check so an unhealthy canary is rolled back.",
		});
	}
	if (!spec.strategy.autoRollback) {
		out.push({
			code: "SLO_AUTOROLLBACK_IGNORED",
			severity: "warn",
			path: "strategy.autoRollback",
			message:
				"A traffic policy always rolls back a canary that breaks its limits; this setting only applies to failures before the canary receives traffic.",
		});
	}
	return out;
}

/**
 * Autoscaling and scale-to-zero. Sleeping needs a public domain (the waker answers for the host), a workload that
 * can be stopped and started at will, and an explicit yes when it keeps volumes. Each rule names the field to change.
 */
function scalingViolations(spec: PolicySpec, ctx: PolicyContext): Violation[] {
	const scaling = spec.scaling;
	if (!isScalable(scaling)) return [];
	const out: Violation[] = [];
	const max = effectiveMaxReplicas(scaling, ctx.maxReplicas);
	if (ctx.maxReplicas !== undefined && (scaling.maxReplicas ?? 0) > ctx.maxReplicas) {
		out.push(
			err(
				"SCALING_MAX_EXCEEDED",
				"scaling.maxReplicas",
				`The maximum of ${scaling.maxReplicas} replicas exceeds the organization limit of ${ctx.maxReplicas}.`,
			),
		);
	}
	if (spec.replicas < 1) {
		out.push(
			err(
				"SCALING_REPLICAS_ZERO",
				"replicas",
				"Replicas is the count a deploy starts with, so it must be at least 1 when the service scales or sleeps. Sleeping is what takes it to zero.",
			),
		);
	}
	if (scaling.mode === "auto") {
		const floor = awakeFloor(scaling);
		if (scaling.minReplicas > max) {
			out.push(
				err(
					"SCALING_MIN_ABOVE_LIMIT",
					"scaling.minReplicas",
					`The minimum of ${scaling.minReplicas} replicas is above the limit of ${max}.`,
				),
			);
		}
		if (scaling.maxReplicas !== undefined && spec.replicas > scaling.maxReplicas) {
			out.push(
				err(
					"SCALING_REPLICAS_ABOVE_MAX",
					"replicas",
					`Replicas ${spec.replicas} is above the autoscaling maximum of ${scaling.maxReplicas}.`,
				),
			);
		} else if (spec.replicas >= 1 && spec.replicas < floor) {
			out.push(
				err(
					"SCALING_REPLICAS_BELOW_MIN",
					"replicas",
					`Replicas ${spec.replicas} is below the autoscaling minimum of ${floor}.`,
				),
			);
		}
		if (scaling.minReplicas === 0 && !scaling.sleep.enabled) {
			out.push(
				err(
					"SCALING_MIN_ZERO_NEEDS_SLEEP",
					"scaling.minReplicas",
					"A minimum of 0 means the service sleeps when idle. Turn sleep on, or set the minimum to 1 or more.",
				),
			);
		}
		if (spec.volumes.length > 0 && max > 1) {
			out.push({
				code: "SCALING_VOLUMES_MULTI_REPLICA",
				severity: "warn",
				path: "scaling.maxReplicas",
				message:
					"The service has volumes and may run several replicas, which then share them. Only scale out a service whose data tolerates concurrent writers.",
			});
		}
	}
	if (scaling.sleep.enabled) out.push(...sleepViolations(spec, scaling));
	return out;
}

function sleepViolations(spec: PolicySpec, scaling: Scaling): Violation[] {
	const out: Violation[] = [];
	const at = "scaling.sleep.enabled";
	if (spec.exposure !== "public" || spec.domains.length === 0) {
		out.push(
			err(
				"SLEEP_REQUIRES_DOMAIN",
				at,
				"A service can only sleep when it has a public HTTP domain: the first request is what wakes it. Add a domain, or turn sleep off.",
			),
		);
	}
	if (spec.ports.some((p) => p.publish !== undefined)) {
		out.push(
			err(
				"SLEEP_PUBLISHED_PORTS",
				at,
				"A service with a published port cannot sleep: nothing would wake it when a client connects to that port.",
			),
		);
	}
	if (spec.volumes.length > 0 && !scaling.sleep.confirmVolumes) {
		out.push(
			err(
				"SLEEP_VOLUMES_UNCONFIRMED",
				"scaling.sleep.confirmVolumes",
				"The service keeps data in volumes. Stopping and starting it is safe only if it shuts down cleanly and one replica writes at a time. Confirm that to let it sleep.",
			),
		);
	}
	if (spec.health === undefined) {
		out.push({
			code: "SLEEP_NO_HEALTH_CHECK",
			severity: "warn",
			path: "health",
			message:
				"Without a health check the first request is let through once the container has run for a few seconds, which can be before the app listens. Add a health check for a smoother wake.",
		});
	}
	return out;
}

/** Published ports: policy gate, reserved and privileged ports, bind address and collisions inside the spec. */
function publishViolations(spec: PolicySpec, ctx: PolicyContext): Violation[] {
	const out: Violation[] = [];
	const bound: { protocol: string; hostPort: number; bind: string; index: number }[] = [];
	spec.ports.forEach((p, i) => {
		const publish = p.publish;
		if (!publish) return;
		const at = `ports.${i}.publish`;
		if (!ctx.allowPublishedPorts) {
			out.push(
				err(
					"PUBLISH_DISABLED",
					at,
					"Publishing ports on the node is disabled by the organization policy.",
				),
			);
			return;
		}
		const reserved = RESERVED_HOST_PORTS[publish.hostPort];
		if (reserved !== undefined) {
			out.push(
				err(
					"PUBLISH_PORT_RESERVED",
					`${at}.hostPort`,
					`Host port ${publish.hostPort} is used by ${reserved} and cannot be published.`,
				),
			);
		} else if (publish.hostPort < PRIVILEGED_PORT_LIMIT && !ctx.allowPrivilegedHostPorts) {
			out.push(
				err(
					"PUBLISH_PRIVILEGED_PORT",
					`${at}.hostPort`,
					`Host port ${publish.hostPort} is below ${PRIVILEGED_PORT_LIMIT}. The organization policy does not allow privileged host ports.`,
				),
			);
		}
		const bind = effectiveBindAddress(publish);
		if (bind !== LOOPBACK_BIND_ADDRESS && !ctx.allowPublishOnAllInterfaces) {
			out.push(
				err(
					"PUBLISH_BIND_DENIED",
					`${at}.bindAddress`,
					`Publishing on ${bind === ALL_INTERFACES_BIND_ADDRESS ? "all interfaces" : bind} is disabled by the organization policy. Only ${LOOPBACK_BIND_ADDRESS} is allowed.`,
				),
			);
		}
		const mine = { protocol: p.protocol, hostPort: publish.hostPort, bind, index: i };
		const clash = bound.find((b) => publishConflicts(b, mine));
		if (clash) {
			out.push(
				err(
					"PUBLISH_DUPLICATE",
					`${at}.hostPort`,
					`Host port ${publish.hostPort}/${p.protocol} is already published by port entry ${clash.index + 1}.`,
				),
			);
		}
		bound.push(mine);
	});
	return out;
}

const encoder = new TextEncoder();

/** Config file mounts: forbidden and overlapping paths, and the total size. */
function configMountViolations(spec: PolicySpec): Violation[] {
	const out: Violation[] = [];
	const taken: { path: string; label: string }[] = spec.volumes.map((v) => ({
		path: v.mountPath,
		label: `volume ${v.name}`,
	}));
	let bytes = 0;
	spec.configMounts.forEach((m, i) => {
		const at = `configMounts.${i}.mountPath`;
		if (FORBIDDEN_MOUNT_PREFIXES.some((p) => isUnderPrefix(m.mountPath, p))) {
			out.push(
				err("CONFIG_MOUNT_FORBIDDEN_PATH", at, `Mounting files at ${m.mountPath} is not allowed.`),
			);
		}
		const overlap = taken.find(
			(t) => isUnderPrefix(m.mountPath, t.path) || isUnderPrefix(t.path, m.mountPath),
		);
		if (overlap) {
			out.push(
				err(
					"CONFIG_MOUNT_PATH_CONFLICT",
					at,
					`${m.mountPath} overlaps ${overlap.label} (${overlap.path}). Mounts cannot be nested.`,
				),
			);
		}
		taken.push({ path: m.mountPath, label: `config mount ${i + 1}` });
		for (const f of m.files)
			bytes += f.content === undefined ? 0 : encoder.encode(f.content).length;
	});
	if (bytes > CONFIG_MOUNTS_MAX_BYTES) {
		out.push(
			err(
				"CONFIG_MOUNT_TOO_LARGE",
				"configMounts",
				`Config files total ${Math.ceil(bytes / 1024)} KiB, over the limit of ${CONFIG_MOUNTS_MAX_BYTES / 1024} KiB.`,
			),
		);
	}
	return out;
}

/**
 * The container identity and network fields. Root is refused under the restricted profile whichever field asks for
 * it, and an extra network is refused unless the organization allows it and the name is not a platform or engine network.
 */
function runtimeOptionViolations(spec: PolicySpec, ctx: PolicyContext): Violation[] {
	const out: Violation[] = [];
	if (spec.security.profile === "restricted") {
		const { uid, gid } = effectiveRunAs(spec);
		if (uid === 0 || gid === 0) {
			out.push(
				err(
					"USER_ROOT_DENIED",
					"user",
					"The restricted pod security profile does not allow running as root (user or group 0).",
				),
			);
		}
	}
	if (spec.extraNetworks.length > 0 && !ctx.allowExtraNetworks) {
		out.push(
			err(
				"EXTRA_NETWORKS_DENIED",
				"extraNetworks",
				"Joining extra networks is disabled by policy. An organization owner can allow it in the policy settings.",
			),
		);
	}
	spec.extraNetworks.forEach((name, i) => {
		if (isReservedNetworkName(name)) {
			out.push(
				err(
					"EXTRA_NETWORK_RESERVED",
					`extraNetworks.${i}`,
					`${name} is a platform or engine network. A service cannot join it.`,
				),
			);
		}
	});
	return out;
}

/** What a Kubernetes node cannot honour. The Docker-only fields are refused there instead of being ignored. */
export function kubernetesUnsupportedViolations(
	spec: Pick<PolicySpec, "ulimits" | "extraNetworks" | "restartPolicy"> & {
		releaseCommand?: readonly string[] | undefined;
	},
): Violation[] {
	const out: Violation[] = [];
	if (spec.releaseCommand !== undefined && spec.releaseCommand.length > 0) {
		out.push(
			err(
				"K8S_RELEASE_COMMAND_UNSUPPORTED",
				"releaseCommand",
				"Kubernetes nodes cannot run a release command before a deployment. Run the step as a Job or an init container of your own, or move the service to a Docker node.",
			),
		);
	}
	if (spec.ulimits.length > 0) {
		out.push(
			err(
				"K8S_ULIMITS_UNSUPPORTED",
				"ulimits",
				"Kubernetes nodes do not support process limits (ulimits).",
			),
		);
	}
	if (spec.extraNetworks.length > 0) {
		out.push(
			err(
				"K8S_EXTRA_NETWORKS_UNSUPPORTED",
				"extraNetworks",
				"Kubernetes nodes do not support extra networks. Pods already share the cluster network.",
			),
		);
	}
	if (spec.restartPolicy === "no" || spec.restartPolicy === "on-failure") {
		out.push(
			err(
				"K8S_RESTART_POLICY_UNSUPPORTED",
				"restartPolicy",
				`Kubernetes deployments always restart their pods, so the restart policy ${spec.restartPolicy} is not supported. Use always or unless-stopped.`,
			),
		);
	}
	return out;
}

export function evaluateWorkloadPolicy(
	input: { image: string | null; spec: PolicySpec },
	ctx: PolicyContext = {},
): Violation[] {
	const out: Violation[] = [];
	const { image, spec } = input;
	const add = (v: Violation) => out.push(v);

	if (image) {
		if (!imageHasPinnedTag(image)) {
			add({
				code: "IMAGE_UNPINNED",
				severity: ctx.blockLatestTag ? "error" : "warn",
				path: "source.image",
				message: "Image has no pinned tag or digest. Use a version tag or @sha256 digest.",
			});
		}
		// An image built on the node that runs it is in no registry.
		// `ImageSourceSchema` keeps users from naming one.
		if (ctx.allowedRegistries && ctx.allowedRegistries.length > 0 && !isLocalImage(image)) {
			const host = imageRegistryHost(image);
			if (!ctx.allowedRegistries.includes(host)) {
				add({
					code: "IMAGE_REGISTRY_DENIED",
					severity: "error",
					path: "source.image",
					message: `Registry ${host} is not on the allowlist.`,
				});
			}
		}
	}

	if (ctx.maxReplicas !== undefined && spec.replicas > ctx.maxReplicas) {
		add({
			code: "REPLICAS_EXCEEDED",
			severity: "error",
			path: "replicas",
			message: `Replicas ${spec.replicas} exceeds the limit of ${ctx.maxReplicas}.`,
		});
	}

	const over = (code: string, path: string, message: string) =>
		add({ code, severity: "error", path, message });
	if (ctx.maxMemoryMiB !== undefined && spec.resources.memoryMiB > ctx.maxMemoryMiB) {
		over(
			"MEMORY_EXCEEDS_POLICY",
			"resources.memoryMiB",
			`The organization limits a service to ${ctx.maxMemoryMiB} MiB of memory per replica; this one asks for ${spec.resources.memoryMiB}.`,
		);
	}
	if (ctx.maxCpuMillis !== undefined && spec.resources.cpuMillis > ctx.maxCpuMillis) {
		over(
			"CPU_EXCEEDS_POLICY",
			"resources.cpuMillis",
			`The organization limits a service to ${ctx.maxCpuMillis} millicores per replica; this one asks for ${spec.resources.cpuMillis}.`,
		);
	}
	if (ctx.maxVolumes !== undefined && spec.volumes.length > ctx.maxVolumes) {
		over(
			"VOLUMES_EXCEED_POLICY",
			"volumes",
			`The organization limits a service to ${ctx.maxVolumes} volume${ctx.maxVolumes === 1 ? "" : "s"}; this one has ${spec.volumes.length}.`,
		);
	}
	if (ctx.maxVolumeGiB !== undefined) {
		const limit = ctx.maxVolumeGiB;
		spec.volumes.forEach((v, i) => {
			if (v.sizeGiB > limit) {
				over(
					"VOLUME_SIZE_EXCEEDS_POLICY",
					`volumes.${i}.sizeGiB`,
					`The organization limits a volume to ${limit} GiB; ${v.name} asks for ${v.sizeGiB}.`,
				);
			}
		});
	}
	spec.volumes.forEach((v, i) => {
		if (FORBIDDEN_MOUNT_PREFIXES.some((p) => isUnderPrefix(v.mountPath, p))) {
			add({
				code: "VOLUME_FORBIDDEN_PATH",
				severity: "error",
				path: `volumes.${i}.mountPath`,
				message: `Mounting ${v.mountPath} is not allowed.`,
			});
		}
	});

	for (const [key, value] of Object.entries(spec.env)) {
		if (FORBIDDEN_ENV_KEYS.has(key.toUpperCase())) {
			add({
				code: "ENV_FORBIDDEN_KEY",
				severity: "error",
				path: `env.${key}`,
				message: `Environment variable ${key} is not allowed.`,
			});
		} else if (SECRET_LIKE_KEY.test(key) && value.length > 0) {
			add({
				code: "ENV_LOOKS_SECRET",
				severity: "warn",
				path: `env.${key}`,
				message: `${key} looks like a secret. Store it as a secret instead of plain environment.`,
			});
		}
	}

	if (spec.security.profile === "baseline" && !ctx.allowBaselineProfile) {
		add({
			code: "PROFILE_BASELINE_DENIED",
			severity: "error",
			path: "security.profile",
			message: "The baseline pod security profile is disabled by policy.",
		});
	}
	if (spec.security.profile === "restricted") {
		for (const cap of spec.security.capabilitiesAdd) {
			if (cap !== "NET_BIND_SERVICE") {
				add({
					code: "CAPABILITY_DENIED",
					severity: "error",
					path: "security.capabilitiesAdd",
					message: `Capability ${cap} requires the baseline profile.`,
				});
			}
		}
	}

	out.push(
		...routingViolations(spec),
		...publishViolations(spec, ctx),
		...configMountViolations(spec),
		...trafficPolicyViolations(spec),
		...scalingViolations(spec, ctx),
		...runtimeOptionViolations(spec, ctx),
	);

	const exposed = new Set(spec.ports.map((p) => p.container));
	spec.domains.forEach((d, i) => {
		if (!exposed.has(d.port)) {
			add({
				code: "DOMAIN_PORT_NOT_EXPOSED",
				severity: "error",
				path: `domains.${i}.port`,
				message: `Domain ${d.host} targets port ${d.port}, which the service does not expose.`,
			});
		}
		if (d.certificateId !== undefined && !d.https) {
			add({
				code: "CERTIFICATE_REQUIRES_HTTPS",
				severity: "error",
				path: `domains.${i}.certificateId`,
				message: `Domain ${d.host} has a certificate but https is off.`,
			});
		}
		if (d.dnsProviderId !== undefined) {
			if (!d.https) {
				add({
					code: "DNS_PROVIDER_REQUIRES_HTTPS",
					severity: "error",
					path: `domains.${i}.dnsProviderId`,
					message: `Domain ${d.host} has a DNS provider for its certificate but https is off.`,
				});
			}
			if (d.certificateId !== undefined) {
				add({
					code: "DNS_PROVIDER_WITH_CERTIFICATE",
					severity: "error",
					path: `domains.${i}.dnsProviderId`,
					message: `Domain ${d.host} names both a custom certificate and a DNS provider. Pick one source for its certificate.`,
				});
			}
			if (d.host === "localhost" || d.host.endsWith(".localhost")) {
				add({
					code: "DNS_PROVIDER_LOCAL_HOST",
					severity: "error",
					path: `domains.${i}.dnsProviderId`,
					message: `${d.host} has no public DNS, so a DNS challenge cannot validate it.`,
				});
			}
		}
		if (d.wildcard === true && !d.https) {
			add({
				code: "WILDCARD_REQUIRES_HTTPS",
				severity: "error",
				path: `domains.${i}.https`,
				message: `Wildcard domain ${d.host} needs https: its certificate is the reason it exists.`,
			});
		}
	});

	return out;
}

export function evaluateServiceSpecPolicy(spec: ServiceSpec, ctx: PolicyContext = {}): Violation[] {
	const {
		source: _source,
		nodeId: _nodeId,
		secretEnv: _secretEnv,
		databaseLinks: _databaseLinks,
		database: _database,
		basicAuth: _basicAuth,
		...rest
	} = spec;
	const violations = evaluateWorkloadPolicy(
		{ image: spec.source.type === "image" ? spec.source.image : null, spec: rest },
		ctx,
	);
	if (spec.database !== undefined && isScalable(spec.scaling) && spec.scaling.sleep.enabled) {
		violations.push({
			code: "SLEEP_DATABASE",
			severity: "error",
			path: "scaling.sleep.enabled",
			message:
				"A database cannot sleep: clients keep long-lived connections and nothing could wake it. Turn sleep off.",
		});
	}
	if (spec.basicAuth && spec.domains.length === 0) {
		violations.push({
			code: "BASIC_AUTH_NO_DOMAINS",
			severity: "warn",
			path: "basicAuth",
			message: "Basic auth protects the service's domains, and the service has none.",
		});
	}
	spec.secretEnv.forEach((s, i) => {
		if (FORBIDDEN_ENV_KEYS.has(s.name.toUpperCase())) {
			violations.push({
				code: "ENV_FORBIDDEN_KEY",
				severity: "error",
				path: `secretEnv.${i}.name`,
				message: `Environment variable ${s.name} is not allowed.`,
			});
		}
	});
	spec.databaseLinks.forEach((l, i) => {
		if (FORBIDDEN_ENV_KEYS.has(l.env.toUpperCase())) {
			violations.push({
				code: "ENV_FORBIDDEN_KEY",
				severity: "error",
				path: `databaseLinks.${i}.env`,
				message: `Environment variable ${l.env} is not allowed.`,
			});
		}
	});
	return violations;
}

/** The policy a node enforces for one desired workload: the baseline ceiling and the published port rules it was sent. */
export function workloadPolicyContext(desired: DesiredWorkload): PolicyContext {
	const limits = desired.resourcePolicy;
	return {
		allowBaselineProfile: desired.podSecurityEnforce === "baseline",
		allowPublishedPorts: desired.publishPolicy.allowPublishedPorts,
		allowPublishOnAllInterfaces: desired.publishPolicy.allowAllInterfaces,
		allowPrivilegedHostPorts: desired.publishPolicy.allowPrivilegedPorts,
		allowExtraNetworks: desired.allowExtraNetworks,
		...(limits.maxMemoryMiB === null ? {} : { maxMemoryMiB: limits.maxMemoryMiB }),
		...(limits.maxCpuMillis === null ? {} : { maxCpuMillis: limits.maxCpuMillis }),
		...(limits.maxVolumes === null ? {} : { maxVolumes: limits.maxVolumes }),
		...(limits.maxVolumeGiB === null ? {} : { maxVolumeGiB: limits.maxVolumeGiB }),
	};
}

/**
 * Everything a node checks before it touches the engine: the workload policy plus that every certificate a domain
 * names was delivered, every delivered certificate is used, and basic auth has a host to protect.
 */
export function evaluateDesiredWorkload(
	desired: DesiredWorkload,
	local: PolicyContext = {},
): Violation[] {
	const derived = workloadPolicyContext(desired);
	const violations = evaluateWorkloadPolicy(
		{ image: desired.image, spec: desired.spec },
		{
			...derived,
			...local,
			allowBaselineProfile: local.allowBaselineProfile ?? derived.allowBaselineProfile,
			// A node can forbid what the organization allows, never the other way round.
			allowPublishedPorts: derived.allowPublishedPorts && (local.allowPublishedPorts ?? true),
			allowPublishOnAllInterfaces:
				derived.allowPublishOnAllInterfaces && (local.allowPublishOnAllInterfaces ?? true),
			allowPrivilegedHostPorts:
				derived.allowPrivilegedHostPorts && (local.allowPrivilegedHostPorts ?? true),
			allowExtraNetworks: derived.allowExtraNetworks && (local.allowExtraNetworks ?? true),
		},
	);
	const delivered = new Set(desired.certificates.map((c) => c.id));
	const used = new Set<string>();
	desired.spec.domains.forEach((d, i) => {
		if (d.certificateId === undefined) return;
		used.add(d.certificateId);
		if (!delivered.has(d.certificateId)) {
			violations.push(
				err(
					"CERTIFICATE_NOT_DELIVERED",
					`domains.${i}.certificateId`,
					`Domain ${d.host} names a certificate that was not delivered with the workload.`,
				),
			);
		}
	});
	for (const c of desired.certificates) {
		if (!used.has(c.id)) {
			violations.push(
				err(
					"CERTIFICATE_UNUSED",
					"certificates",
					"A certificate was delivered that no domain uses. It is refused so keys are not copied to nodes that do not need them.",
				),
			);
			break;
		}
	}

	const resolvers = new Map(desired.dnsResolvers.map((r) => [r.providerId, r.kind]));
	const usedResolvers = new Set<string>();
	const kindOwner = new Map<string, string>();
	desired.spec.domains.forEach((d, i) => {
		if (d.dnsProviderId === undefined) return;
		usedResolvers.add(d.dnsProviderId);
		const kind = resolvers.get(d.dnsProviderId);
		if (kind === undefined) {
			violations.push(
				err(
					"DNS_PROVIDER_NOT_DELIVERED",
					`domains.${i}.dnsProviderId`,
					`Domain ${d.host} names a DNS provider that was not delivered with the workload.`,
				),
			);
			return;
		}
		// The proxy reads one set of credentials per provider kind, so two providers of one kind cannot coexist.
		const owner = kindOwner.get(kind);
		if (owner !== undefined && owner !== d.dnsProviderId) {
			violations.push(
				err(
					"DNS_PROVIDER_KIND_CONFLICT",
					`domains.${i}.dnsProviderId`,
					`Domain ${d.host} uses a second ${kind} DNS provider. The edge proxy holds the credentials of one provider per kind.`,
				),
			);
		}
		kindOwner.set(kind, d.dnsProviderId);
	});
	for (const r of desired.dnsResolvers) {
		if (!usedResolvers.has(r.providerId)) {
			violations.push(
				err(
					"DNS_RESOLVER_UNUSED",
					"dnsResolvers",
					"A DNS resolver was delivered that no domain uses.",
				),
			);
			break;
		}
	}
	return violations;
}

export function hasErrors(violations: Violation[]): boolean {
	return violations.some((v) => v.severity === "error");
}
