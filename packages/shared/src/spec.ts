import { z } from "zod";
import { ConfigMountSchema, MAX_CONFIG_MOUNTS, ResolvedConfigMountSchema } from "./config-mounts";
import { DnsResolverRefSchema } from "./dns";
import { isLocalImage, normalizeImageReference } from "./local-image";
import {
	absPath,
	ENV_KEY_RE,
	HOSTNAME_RE,
	port,
	routePath,
	SECRET_NAME_RE,
	slug,
	WILDCARD_HOSTNAME_RE,
} from "./patterns";
import { PublishPolicySchema, PublishSchema } from "./ports";
import {
	BasicAuthSchema,
	DeliveredCertificateSchema,
	HashedBasicAuthSchema,
	MAX_CERTIFICATES,
	MAX_REDIRECTS,
	RedirectSchema,
	WwwRedirectSchema,
} from "./routing";
import {
	ContainerHostnameSchema,
	DEFAULT_RESTART_POLICY,
	MAX_EXTRA_NETWORKS,
	MAX_ULIMITS,
	NetworkNameSchema,
	ReleaseCommandSchema,
	ReleaseTimeoutSchema,
	RestartPolicySchema,
	UlimitSchema,
	UserSchema,
} from "./runtime-options";
import { ScalingSchema } from "./scaling";
import { SloSchema } from "./slo";
import { WatchPathsSchema } from "./watch-paths";

export const ImageSourceSchema = z.object({
	type: z.literal("image"),
	image: z
		.string()
		.min(1)
		.max(255)
		.refine(
			(image) => !isLocalImage(image),
			"this image name is reserved for images built on a node",
		)
		.transform(normalizeImageReference),
	registryId: z.string().optional(),
});

/** Most build-time secrets one dockerfile build takes. */
export const MAX_BUILD_ARG_SECRETS = 32;

/**
 * A build argument whose value is an environment secret. The control plane reads the value at build time and sends it to
 * the node inside the signed build command; the spec only ever holds the secret's name.
 */
export const BuildArgSecretSchema = z.object({
	name: z.string().regex(ENV_KEY_RE),
	secretName: z.string().regex(SECRET_NAME_RE),
});

export const BuildConfigSchema = z.discriminatedUnion("type", [
	z
		.object({
			type: z.literal("dockerfile"),
			dockerfilePath: z.string().min(1).max(255).default("Dockerfile"),
			/** Multi-stage build target (`docker build --target`). Absent builds the last stage. */
			target: z
				.string()
				.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/, "letters, digits, dot, dash and underscore")
				.optional(),
			args: z.record(z.string().regex(ENV_KEY_RE), z.string().max(4096)).default({}),
			/** Build arguments filled from environment secrets, by argument name. Names are unique and never also in `args`. */
			argSecrets: z.array(BuildArgSecretSchema).max(MAX_BUILD_ARG_SECRETS).optional(),
		})
		.superRefine((build, ctx) => {
			const seen = new Set(Object.keys(build.args));
			(build.argSecrets ?? []).forEach((s, i) => {
				if (seen.has(s.name)) {
					ctx.addIssue({
						code: "custom",
						message: `${s.name} is already set as a build argument.`,
						path: ["argSecrets", i, "name"],
					});
				}
				seen.add(s.name);
			});
		}),
	z.object({ type: z.literal("nixpacks") }),
	z.object({
		type: z.literal("static"),
		publishDir: z.string().min(1).max(255).default("."),
	}),
]);

export const GitSourceSchema = z.object({
	type: z.literal("git"),
	repoUrl: z
		.string()
		.max(512)
		.refine((u) => {
			try {
				return new URL(u).protocol === "https:";
			} catch {
				return false;
			}
		}, "repository URL must be https"),
	ref: z.string().min(1).max(255).default("main"),
	gitProviderId: z.string().optional(),
	rootDir: z
		.string()
		.max(255)
		.default(".")
		.refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "must be a relative path"),
	build: BuildConfigSchema.default({ type: "dockerfile", dockerfilePath: "Dockerfile", args: {} }),
	/**
	 * Push events deploy only when a changed file matches one of these globs (relative to the repository
	 * root). Absent or empty means every push deploys.
	 */
	watchPaths: WatchPathsSchema.optional(),
});

/**
 * A source uploaded as a zip or tar.gz. `uploadId` names one stored archive (a replacement upload has a new id,
 * so a revision keeps pointing at the bytes it was built from until that upload is deleted).
 */
export const UploadSourceSchema = z.object({
	type: z.literal("upload"),
	uploadId: z.string().min(1).max(64),
	rootDir: z
		.string()
		.max(255)
		.default(".")
		.refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "must be a relative path"),
	build: BuildConfigSchema.default({ type: "dockerfile", dockerfilePath: "Dockerfile", args: {} }),
});

export const SourceSchema = z.discriminatedUnion("type", [
	ImageSourceSchema,
	GitSourceSchema,
	UploadSourceSchema,
]);

export const PortSchema = z.object({
	container: port,
	protocol: z.enum(["tcp", "udp"]).default("tcp"),
	/** Publish the port on the node. Needs the organization policy `allowPublishedPorts`. */
	publish: PublishSchema.optional(),
});

/** A hostname, or `*.base` for a wildcard domain. Whether the wildcard form is allowed is decided by the object. */
const domainHost = z
	.string()
	.toLowerCase()
	.refine((h) => HOSTNAME_RE.test(h) || WILDCARD_HOSTNAME_RE.test(h), "must be a valid hostname");

export const DomainSchema = z
	.object({
		host: domainHost,
		port,
		path: routePath.default("/"),
		https: z.boolean().default(true),
		/** Organization certificate served for this host instead of an ACME one. Needs `https`. */
		certificateId: z.string().min(1).max(64).optional(),
		/**
		 * Organization DNS provider that answers the ACME DNS-01 challenge for this host (Docker nodes). It is what
		 * makes a wildcard certificate possible. Needs `https`, excludes `certificateId`.
		 */
		dnsProviderId: z.string().min(1).max(64).optional(),
		/** The host is `*.base` and covers every direct subdomain. Needs `dnsProviderId` or `certificateId`. */
		wildcard: z.literal(true).optional(),
	})
	.superRefine((d, ctx) => {
		const wildcardHost = d.host.startsWith("*.");
		if (wildcardHost && d.wildcard !== true) {
			ctx.addIssue({
				code: "custom",
				path: ["wildcard"],
				message: "a wildcard host must be marked as a wildcard domain",
			});
		}
		if (d.wildcard === true && !wildcardHost) {
			ctx.addIssue({
				code: "custom",
				path: ["host"],
				message: "a wildcard domain needs a host that starts with *.",
			});
		}
		if (d.wildcard === true && d.dnsProviderId === undefined && d.certificateId === undefined) {
			ctx.addIssue({
				code: "custom",
				path: ["dnsProviderId"],
				message: "a wildcard domain needs a DNS provider (or a custom certificate)",
			});
		}
	});

export const VolumeSchema = z.object({
	name: slug,
	mountPath: absPath,
	sizeGiB: z.number().int().min(1).max(10_000).default(1),
});

export const HealthSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("http"),
		path: z.string().startsWith("/").max(255).default("/"),
		port,
		intervalSec: z.number().int().min(1).max(300).default(10),
		timeoutSec: z.number().int().min(1).max(60).default(3),
		retries: z.number().int().min(1).max(20).default(3),
		startPeriodSec: z.number().int().min(0).max(600).default(10),
	}),
	z.object({
		type: z.literal("tcp"),
		port,
		intervalSec: z.number().int().min(1).max(300).default(10),
		timeoutSec: z.number().int().min(1).max(60).default(3),
		retries: z.number().int().min(1).max(20).default(3),
		startPeriodSec: z.number().int().min(0).max(600).default(10),
	}),
	z.object({
		type: z.literal("cmd"),
		command: z.array(z.string().max(512)).min(1).max(32),
		intervalSec: z.number().int().min(1).max(300).default(10),
		timeoutSec: z.number().int().min(1).max(60).default(3),
		retries: z.number().int().min(1).max(20).default(3),
		startPeriodSec: z.number().int().min(0).max(600).default(10),
	}),
]);

export const StrategySchema = z
	.object({
		type: z.enum(["recreate", "rolling", "bluegreen", "canary"]).default("rolling"),
		canaryPercent: z.number().int().min(1).max(99).default(10),
		healthGateSec: z.number().int().min(5).max(900).default(60),
		autoRollback: z.boolean().default(true),
		/** Stepped canary judged by live traffic. Absent: the time-gated canary above. Only for `type: canary`. */
		slo: SloSchema.optional(),
	})
	.superRefine((strategy, ctx) => {
		if (strategy.slo !== undefined && strategy.type !== "canary") {
			ctx.addIssue({
				code: "custom",
				path: ["slo"],
				message: "A traffic policy (slo) is only valid for the canary strategy.",
			});
		}
	});

export const SecuritySchema = z.object({
	profile: z.enum(["restricted", "baseline"]).default("restricted"),
	runAsUser: z.number().int().min(1).max(65535).default(10001),
	runAsGroup: z.number().int().min(1).max(65535).default(10001),
	readOnlyRootFilesystem: z.boolean().default(false),
	allowPrivilegeEscalation: z.literal(false).default(false),
	capabilitiesAdd: z
		.array(z.enum(["NET_BIND_SERVICE", "CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"]))
		.default([]),
});

export const ResourcesSchema = z.object({
	cpuMillis: z.number().int().min(50).max(64_000).default(500),
	memoryMiB: z.number().int().min(32).max(262_144).default(512),
});

export const DATABASE_ENGINES = ["postgres", "mysql", "mariadb", "mongo", "redis"] as const;
export const DatabaseEngineSchema = z.enum(DATABASE_ENGINES);
export type DatabaseEngine = z.infer<typeof DatabaseEngineSchema>;

export const DatabaseDescriptorSchema = z.object({
	engine: DatabaseEngineSchema,
	version: z.string().min(1).max(32),
	databaseName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/),
	username: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/),
});

export const SecretRefSchema = z.object({
	name: z.string().regex(ENV_KEY_RE),
	secretName: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
});

/** Which piece of a database connection a link injects. */
export const DATABASE_LINK_PARTS = [
	"url",
	"host",
	"port",
	"username",
	"password",
	"database",
] as const;
export const DatabaseLinkPartSchema = z.enum(DATABASE_LINK_PARTS);
export type DatabaseLinkPart = z.infer<typeof DatabaseLinkPartSchema>;

/**
 * Inject a connection detail of a database service of the same environment into an environment variable.
 * The control plane reads it at deploy time, so the value is never part of the spec.
 */
export const DatabaseLinkSchema = z.object({
	env: z.string().regex(ENV_KEY_RE),
	service: slug,
	part: DatabaseLinkPartSchema.default("url"),
});
export type DatabaseLink = z.infer<typeof DatabaseLinkSchema>;

export const MAX_DATABASE_LINKS = 16;

export const ServiceSpecObjectSchema = z.object({
	source: SourceSchema,
	nodeId: z.string().min(1),
	replicas: z.number().int().min(0).max(50).default(1),
	command: z.array(z.string().max(1024)).max(64).optional(),
	args: z.array(z.string().max(1024)).max(64).optional(),
	workdir: absPath.optional(),
	env: z.record(z.string().regex(ENV_KEY_RE), z.string().max(65_536)).default({}),
	secretEnv: z.array(SecretRefSchema).max(256).default([]),
	databaseLinks: z.array(DatabaseLinkSchema).max(MAX_DATABASE_LINKS).default([]),
	ports: z.array(PortSchema).max(32).default([]),
	resources: ResourcesSchema.default({ cpuMillis: 500, memoryMiB: 512 }),
	volumes: z.array(VolumeSchema).max(16).default([]),
	domains: z.array(DomainSchema).max(32).default([]),
	redirects: z.array(RedirectSchema).max(MAX_REDIRECTS).default([]),
	wwwRedirect: WwwRedirectSchema.default("none"),
	basicAuth: BasicAuthSchema.optional(),
	configMounts: z.array(ConfigMountSchema).max(MAX_CONFIG_MOUNTS).default([]),
	health: HealthSchema.optional(),
	strategy: StrategySchema.default({
		type: "rolling",
		canaryPercent: 10,
		healthGateSec: 60,
		autoRollback: true,
	}),
	security: SecuritySchema.default({
		profile: "restricted",
		runAsUser: 10001,
		runAsGroup: 10001,
		readOnlyRootFilesystem: false,
		allowPrivilegeEscalation: false,
		capabilitiesAdd: [],
	}),
	exposure: z.enum(["public", "internal"]).default("public"),
	database: DatabaseDescriptorSchema.optional(),
	/** Autoscaling and scale-to-zero. Absent keeps `replicas` fixed. */
	scaling: ScalingSchema.optional(),
	/** Resource limits of the container's processes (`ulimit`). Docker only. */
	ulimits: z
		.array(UlimitSchema)
		.max(MAX_ULIMITS)
		.default([])
		.refine((list) => new Set(list.map((u) => u.name)).size === list.length, {
			message: "Each limit can be set once.",
		}),
	/** What the runtime does when the container exits. A spec without it keeps `unless-stopped`. */
	restartPolicy: RestartPolicySchema.default(DEFAULT_RESTART_POLICY),
	/** Numeric `uid` or `uid:gid` the process runs as. Absent runs as `security.runAsUser:runAsGroup`. */
	user: UserSchema.optional(),
	/** The hostname the container sees for itself. Absent keeps the container name. */
	hostname: ContainerHostnameSchema.optional(),
	/** Extra Docker networks the container joins next to its environment network. Needs the organization policy. */
	extraNetworks: z
		.array(NetworkNameSchema)
		.max(MAX_EXTRA_NETWORKS)
		.default([])
		.refine((list) => new Set(list).size === list.length, {
			message: "Each network can be listed once.",
		}),
	/**
	 * A command that runs once, in a short-lived container made from the new image with this service's environment,
	 * before the new revision gets traffic. A failure stops the deployment and the previous revision keeps serving.
	 * Docker nodes only.
	 */
	releaseCommand: ReleaseCommandSchema.optional(),
	/** Seconds the release command may run. Absent means `DEFAULT_RELEASE_TIMEOUT_SEC`. */
	releaseTimeoutSec: ReleaseTimeoutSchema.optional(),
});

/**
 * Cross-field rules of a service spec: an environment variable name is set once (plain, secret or linked), and a
 * database service does not link to other databases.
 */
export function refineServiceSpec(
	spec: Pick<
		z.infer<typeof ServiceSpecObjectSchema>,
		"env" | "secretEnv" | "databaseLinks" | "database"
	>,
	ctx: z.RefinementCtx,
): void {
	const seen = new Set(Object.keys(spec.env));
	spec.secretEnv.forEach((s, i) => {
		if (seen.has(s.name)) {
			ctx.addIssue({
				code: "custom",
				message: `${s.name} is already set as a variable.`,
				path: ["secretEnv", i, "name"],
			});
		}
		seen.add(s.name);
	});
	spec.databaseLinks.forEach((l, i) => {
		if (seen.has(l.env)) {
			ctx.addIssue({
				code: "custom",
				message: `${l.env} is already set by a variable, a secret or another link.`,
				path: ["databaseLinks", i, "env"],
			});
		}
		seen.add(l.env);
	});
	if (spec.database !== undefined && spec.databaseLinks.length > 0) {
		ctx.addIssue({
			code: "custom",
			message: "A database cannot link to another database.",
			path: ["databaseLinks"],
		});
	}
}

export const ServiceSpecSchema = ServiceSpecObjectSchema.superRefine(refineServiceSpec);

export type ServiceSpec = z.infer<typeof ServiceSpecSchema>;
export type ServiceSpecInput = z.input<typeof ServiceSpecSchema>;
export type Source = z.infer<typeof SourceSchema>;
export type GitSource = z.infer<typeof GitSourceSchema>;
export type ImageSource = z.infer<typeof ImageSourceSchema>;
export type UploadSource = z.infer<typeof UploadSourceSchema>;
export type Domain = z.infer<typeof DomainSchema>;
export type Health = z.infer<typeof HealthSchema>;
export type Volume = z.infer<typeof VolumeSchema>;
export type Strategy = z.infer<typeof StrategySchema>;
export type Security = z.infer<typeof SecuritySchema>;

/**
 * What an agent receives to run. Source is already built and pinned to a digest,
 * secrets are already resolved. Never persisted by the control plane.
 */
export const DesiredWorkloadSpecSchema = ServiceSpecObjectSchema.omit({
	source: true,
	nodeId: true,
	secretEnv: true,
	databaseLinks: true,
	database: true,
	basicAuth: true,
	configMounts: true,
	releaseCommand: true,
	releaseTimeoutSec: true,
}).extend({ configMounts: z.array(ResolvedConfigMountSchema).max(MAX_CONFIG_MOUNTS).default([]) });

/** The organization's resource ceilings as a node receives them. Null means no limit. */
export const ResourcePolicySchema = z.object({
	maxMemoryMiB: z.number().int().min(1).nullable().default(null),
	maxCpuMillis: z.number().int().min(1).nullable().default(null),
	maxVolumes: z.number().int().min(0).nullable().default(null),
	maxVolumeGiB: z.number().int().min(1).nullable().default(null),
});
export type ResourcePolicy = z.infer<typeof ResourcePolicySchema>;

export const DesiredWorkloadSchema = z.object({
	workloadId: z.string().min(1),
	revisionId: z.string().min(1),
	orgSlug: slug,
	projectSlug: slug,
	environmentSlug: slug,
	name: slug,
	image: z.string().min(1).max(512),
	pullAuth: z.object({ server: z.string(), username: z.string(), password: z.string() }).optional(),
	/** Config file contents are resolved: secret files carry their plaintext here and nowhere else. */
	spec: DesiredWorkloadSpecSchema,
	secrets: z.record(z.string().regex(ENV_KEY_RE), z.string().max(65_536)).default({}),
	podSecurityEnforce: z.enum(["restricted", "baseline"]).default("restricted"),
	/** Basic auth users with bcrypt hashes. The passwords themselves never leave the control plane. */
	basicAuth: HashedBasicAuthSchema.optional(),
	/** Certificates referenced by `spec.domains[].certificateId`, with their private keys. */
	certificates: z.array(DeliveredCertificateSchema).max(MAX_CERTIFICATES).default([]),
	/**
	 * The DNS-01 resolvers the domains name (`domains[].dnsProviderId`), by provider kind. No credentials: those
	 * reach the edge proxy through `node.prepare`. The node refuses a workload whose resolver it does not have.
	 */
	dnsResolvers: z.array(DnsResolverRefSchema).max(8).default([]),
	/** The part of the organization policy a node re-checks before publishing ports. */
	publishPolicy: PublishPolicySchema.default({
		allowPublishedPorts: false,
		allowAllInterfaces: false,
		allowPrivilegedPorts: false,
	}),
	/** Whether the organization lets services join extra Docker networks. A node refuses `spec.extraNetworks` without it. */
	allowExtraNetworks: z.boolean().default(false),
	/** The organization's resource ceilings, re-checked by the node. Null means no limit. */
	resourcePolicy: ResourcePolicySchema.default({
		maxMemoryMiB: null,
		maxCpuMillis: null,
		maxVolumes: null,
		maxVolumeGiB: null,
	}),
});
export type DesiredWorkload = z.infer<typeof DesiredWorkloadSchema>;

export const WORKLOAD_PHASES = [
	"pending",
	"pulling",
	"starting",
	"running",
	"degraded",
	"stopped",
	"failed",
] as const;
export type WorkloadPhase = (typeof WORKLOAD_PHASES)[number];

/** A canary a node holds next to the stable revision (stepped rollout): its revision and the health of its replicas. */
export const CanaryStatusSchema = z.object({
	revisionId: z.string(),
	phase: z.enum(WORKLOAD_PHASES),
	readyReplicas: z.number().int().min(0),
	desiredReplicas: z.number().int().min(0),
	message: z.string().max(2000).optional(),
});
export type CanaryStatus = z.infer<typeof CanaryStatusSchema>;

export const WorkloadStatusSchema = z.object({
	workloadId: z.string(),
	revisionId: z.string().optional(),
	phase: z.enum(WORKLOAD_PHASES),
	readyReplicas: z.number().int().min(0),
	desiredReplicas: z.number().int().min(0),
	message: z.string().max(2000).optional(),
	/** Container restarts since the workload's replicas were created, summed over replicas. Omitted when zero or unknown. */
	restarts: z.number().int().min(0).optional(),
	/** The workload sleeps on purpose: scaled to zero, requests are answered by the node's waker. */
	asleep: z.boolean().optional(),
	/** Present while the node holds a canary next to the stable revision. `revisionId` is the stable one then. */
	canary: CanaryStatusSchema.optional(),
	updatedAt: z.string(),
});
export type WorkloadStatus = z.infer<typeof WorkloadStatusSchema>;
