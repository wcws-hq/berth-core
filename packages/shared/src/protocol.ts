import { z } from "zod";
import { ACCESS_BATCH_MAX, AccessRecordSchema } from "./access-log";
import {
	DumpRefSchema,
	IMPORT_ARG_MAX,
	IMPORT_TIMEOUT_MAX_SEC,
	ImportPhaseSchema,
	JobIdSchema,
	PinnedImageSchema,
} from "./database-import";
import { DeliveredDnsProviderSchema, MAX_DNS_PROVIDERS } from "./dns";
import { AgentCapabilitySchema, RuntimeKindSchema } from "./enums";
import { PruneTargetsSchema } from "./node-resources";
import { absPath, ENV_KEY_RE, slug } from "./patterns";
import { RELEASE_ARTIFACT_MAX_BYTES, SemverSchema } from "./release";
import { ReleaseCommandSchema, ReleaseTimeoutSchema } from "./runtime-options";
import { BuildConfigSchema, DesiredWorkloadSchema, WorkloadStatusSchema } from "./spec";
import { UploadRefSchema } from "./upload";
import { CheckConfigSchema, UPTIME_TIMEOUT_MAX_SEC } from "./uptime";

export const PROTOCOL_VERSION = 1;
export const AGENT_SUBPROTOCOL = "wcws.agent.v1";
/** Hard cap for a single websocket frame in either direction. */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const COMMAND_TTL_MS = 60_000;

/** Limits of `workload.exec`, shared so the control plane refuses what the agent would refuse. */
export const EXEC_ARG_MAX = 8192;
export const EXEC_ARGV_MAX = 32;
export const EXEC_TIMEOUT_MAX_SEC = 3600;
/** The agent keeps at most this much command output, from the end. */
export const EXEC_OUTPUT_MAX_BYTES = 64 * 1024;

export const WorkloadRefSchema = z.object({
	workloadId: z.string().min(1),
	orgSlug: slug,
	projectSlug: slug,
	environmentSlug: slug,
	name: slug,
});
export type WorkloadRef = z.infer<typeof WorkloadRefSchema>;

export const RegistryAuthSchema = z.object({
	server: z.string().min(1),
	username: z.string().min(1),
	password: z.string().min(1),
});
export type RegistryAuth = z.infer<typeof RegistryAuthSchema>;

export const BackupDestinationSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("local"), path: z.string().min(1) }),
	z.object({
		type: z.literal("s3"),
		endpoint: z.url().optional(),
		region: z.string().min(1),
		bucket: z.string().min(1),
		prefix: z.string().default(""),
		accessKeyId: z.string().min(1),
		secretAccessKey: z.string().min(1),
		forcePathStyle: z.boolean().default(false),
	}),
]);
export type BackupDestination = z.infer<typeof BackupDestinationSchema>;

export const DbCredentialsSchema = z.object({
	engine: z.enum(["postgres", "mysql", "mariadb", "mongo", "redis"]),
	databaseName: z.string(),
	username: z.string(),
	password: z.string(),
});

export const OpSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("node.inspect") }),
	z.object({
		kind: z.literal("node.prepare"),
		ingress: z.object({
			httpPort: z.number().int().min(1).max(65535),
			httpsPort: z.number().int().min(1).max(65535),
			acmeEmail: z.email().optional(),
			/**
			 * DNS providers for the DNS-01 challenge, one per kind, with credentials. They become environment
			 * variables of the edge proxy container (Docker) and are never written to a file or logged.
			 */
			dnsProviders: z
				.array(DeliveredDnsProviderSchema)
				.max(MAX_DNS_PROVIDERS)
				.refine(
					(list) => new Set(list.map((p) => p.kind)).size === list.length,
					"one provider per kind",
				)
				.optional(),
		}),
	}),
	z.object({ kind: z.literal("workload.apply"), workload: DesiredWorkloadSchema }),
	z.object({
		kind: z.literal("workload.remove"),
		ref: WorkloadRefSchema,
		purgeVolumes: z.boolean().default(false),
	}),
	z.object({ kind: z.literal("workload.restart"), ref: WorkloadRefSchema }),
	z.object({ kind: z.literal("workload.stop"), ref: WorkloadRefSchema }),
	z.object({ kind: z.literal("workload.status"), refs: z.array(WorkloadRefSchema).max(500) }),
	/** Stepped canary: move the share of traffic the held canary receives. 0 sends everything to the stable revision. */
	z.object({
		kind: z.literal("workload.canary.setWeight"),
		ref: WorkloadRefSchema,
		percent: z.number().int().min(0).max(99),
	}),
	/** Stepped canary: send all traffic to the canary, drain and remove the previous revision. */
	z.object({ kind: z.literal("workload.canary.promote"), ref: WorkloadRefSchema }),
	/** Stepped canary: send all traffic back to the stable revision and remove the canary. */
	z.object({ kind: z.literal("workload.canary.abort"), ref: WorkloadRefSchema }),
	/**
	 * Autoscaling: run exactly `replicas` replicas of the revision that is serving, without a new revision. Zero is
	 * only accepted for a workload that was deployed with `scaling.sleep`; the node then routes it to its waker.
	 */
	z.object({
		kind: z.literal("workload.scale"),
		ref: WorkloadRefSchema,
		replicas: z.number().int().min(0).max(50),
	}),
	z.object({
		kind: z.literal("stream.logs"),
		streamId: z.string().min(1),
		ref: WorkloadRefSchema,
		tail: z.number().int().min(0).max(5000).default(200),
		follow: z.boolean().default(true),
		/**
		 * Options added in 0.5.7. An older agent drops them (unknown keys are stripped) and answers as before: every
		 * replica merged, whole history, lines without engine timestamps.
		 */
		/** One container of the workload, by full id; left out, every container of the serving revision is merged. */
		containerId: z.string().min(1).max(80).optional(),
		/** Only lines newer than this unix time in seconds. */
		since: z.number().int().min(0).optional(),
		/** Ask the engine to put its own RFC 3339 timestamp at the start of every line. */
		timestamps: z.boolean().optional(),
	}),
	/** The containers of a workload on this node: replicas, a held canary and the previous revision. */
	z.object({ kind: z.literal("workload.containers"), ref: WorkloadRefSchema }),
	z.object({
		kind: z.literal("stream.exec"),
		streamId: z.string().min(1),
		ref: WorkloadRefSchema,
		command: z.array(z.string().max(1024)).min(1).max(32),
		cols: z.number().int().min(10).max(500).default(120),
		rows: z.number().int().min(5).max(200).default(32),
	}),
	z.object({
		kind: z.literal("workload.exec"),
		ref: WorkloadRefSchema,
		command: z.array(z.string().max(EXEC_ARG_MAX)).min(1).max(EXEC_ARGV_MAX),
		timeoutSec: z.number().int().min(1).max(EXEC_TIMEOUT_MAX_SEC),
		env: z
			.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192))
			.refine((env) => Object.keys(env).length <= 64, "at most 64 variables")
			.optional(),
	}),
	/**
	 * Run a release command once in a short-lived container made from the workload's image, with its environment,
	 * network, user, limits and read-write volumes, and without ports or a restart policy. The node pulls the image
	 * first, streams the output as `release.log` events and removes the container whatever happens. It never
	 * touches the containers that serve the workload.
	 */
	z.object({
		kind: z.literal("workload.release"),
		releaseId: z.string().min(1),
		workload: DesiredWorkloadSchema,
		command: ReleaseCommandSchema,
		timeoutSec: ReleaseTimeoutSchema,
	}),
	/**
	 * One phase of a database import: a short-lived container made from `image` that joins the network of the target
	 * database's environment, with a locked-down profile and no published ports. `source.host` is resolved by the
	 * node, every address checked (cloud metadata never, private ranges only when `allowPrivate`), and the checked
	 * address pinned for the container, so a name cannot change its answer between the check and the connection.
	 * Output is streamed as `job.log` events; lines that start with the result marker are collected into the result
	 * instead. The container is removed whatever happens. `workVolume` mounts the job's own volume at `/work`.
	 * `dump` gives the job the dump file of an import from an upload, read-only at `/dump/dump`, in a volume named by
	 * `volumeId` that the phases of one import share. The phase that carries `fetch` downloads the file with that
	 * grant and checks its size and digest before the container starts. The volume survives the phase only when
	 * `keep` is set and the container exits 0; in every other case the node removes it.
	 */
	z.object({
		kind: z.literal("job.import"),
		jobId: JobIdSchema,
		phase: ImportPhaseSchema,
		ref: WorkloadRefSchema,
		image: PinnedImageSchema,
		command: z.array(z.string().max(IMPORT_ARG_MAX)).min(1).max(8),
		env: z
			.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192))
			.refine((env) => Object.keys(env).length <= 64, "at most 64 variables"),
		source: z
			.object({
				host: z
					.string()
					.min(1)
					.max(253)
					.regex(/^[A-Za-z0-9._:-]+$/, "must be a host name or an IP address"),
				allowPrivate: z.boolean(),
			})
			.optional(),
		workVolume: z.boolean(),
		dump: z
			.object({
				volumeId: JobIdSchema,
				fetch: DumpRefSchema.optional(),
				keep: z.boolean(),
			})
			.optional(),
		memoryMiB: z.number().int().min(128).max(8192),
		timeoutSec: z.number().int().min(10).max(IMPORT_TIMEOUT_MAX_SEC),
	}),
	/** Kill the container of a job by its id. Answers whether one was running. */
	z.object({ kind: z.literal("job.cancel"), jobId: JobIdSchema }),
	z.object({ kind: z.literal("stream.close"), streamId: z.string().min(1) }),
	z
		.object({
			kind: z.literal("build.run"),
			buildId: z.string().min(1),
			/** A git source sets `repoUrl` and `ref`; an uploaded source sets `upload` instead. Exactly one source. */
			repoUrl: z.url().optional(),
			ref: z.string().min(1).optional(),
			gitToken: z.string().optional(),
			upload: UploadRefSchema.optional(),
			rootDir: z.string().default("."),
			build: BuildConfigSchema,
			imageRef: z.string().min(1),
			pushAuth: RegistryAuthSchema.optional(),
			/**
			 * Build for this node only: the image is tagged under `LOCAL_IMAGE_PREFIX`, never pushed,
			 * and the result is that tag with the image id as digest. Needs no `pushAuth`.
			 */
			localOnly: z.boolean().optional(),
			/** Build without the layer cache (`docker build --no-cache`). */
			noCache: z.boolean().optional(),
			/**
			 * Values of `build.argSecrets`, by argument name, resolved by the control plane for this build only. They are
			 * passed as build arguments and scrubbed from every log line whatever their length.
			 */
			secretArgs: z.record(z.string().regex(ENV_KEY_RE), z.string().max(65_536)).optional(),
			timeoutSec: z.number().int().min(30).max(3600).default(900),
		})
		.refine(
			(op) => (op.upload !== undefined) !== (op.repoUrl !== undefined),
			"a build has either a repository or an upload as its source",
		)
		.refine(
			(op) => op.repoUrl === undefined || op.ref !== undefined,
			"a repository build needs a ref",
		)
		.refine(
			(op) => op.upload === undefined || op.gitToken === undefined,
			"an upload build carries no git token",
		),
	z.object({
		kind: z.literal("image.scan"),
		image: z.string().min(1),
		pullAuth: RegistryAuthSchema.optional(),
	}),
	/**
	 * Compare the image a workload runs with what its registry serves for the same tag, without pulling anything. The
	 * node answers with the digests it has (`ref` names the workload whose running container to look at; without it
	 * the node's copy of the tag is used) and the digest the registry serves now. A digest reference is refused:
	 * it can never move. Credentials are only ever sent to the registry the image lives on.
	 */
	z.object({
		kind: z.literal("image.check"),
		image: z.string().min(1).max(512),
		ref: WorkloadRefSchema.optional(),
		pullAuth: RegistryAuthSchema.optional(),
	}),
	/**
	 * Scan the image a workload runs for known vulnerabilities (`VulnScanResultSchema`). The node exports the image
	 * its serving container was started from (the node's copy of `image` when none is running) from its own engine and
	 * scans the archive in a short-lived, locked-down scanner container with no network access to the engine and no
	 * registry credentials. A report over the size cap, a scan over its time limit or an image too large to export is
	 * an error, never a partial answer.
	 */
	z.object({
		kind: z.literal("image.vulnScan"),
		image: z.string().min(1).max(512),
		ref: WorkloadRefSchema,
	}),
	z.object({
		kind: z.literal("backup.run"),
		backupRunId: z.string().min(1),
		ref: WorkloadRefSchema,
		db: DbCredentialsSchema,
		destination: BackupDestinationSchema,
		ageRecipient: z.string().min(1),
	}),
	z.object({
		kind: z.literal("backup.restore"),
		backupRunId: z.string().min(1),
		ref: WorkloadRefSchema,
		db: DbCredentialsSchema,
		source: BackupDestinationSchema,
		objectKey: z.string().min(1),
		ageIdentity: z.string().min(1),
	}),
	z.object({
		kind: z.literal("backup.delete"),
		destination: BackupDestinationSchema,
		objectKey: z.string().min(1),
	}),
	z.object({ kind: z.literal("node.resources") }),
	z.object({
		kind: z.literal("node.prune"),
		targets: PruneTargetsSchema,
		/** List what would be removed and remove nothing. */
		dryRun: z.boolean(),
		/** Required for `unusedVolumes`: pruning volumes deletes data nothing is using right now. */
		confirm: z.boolean(),
	}),
	z.object({
		kind: z.literal("volume.backup"),
		backupRunId: z.string().min(1),
		ref: WorkloadRefSchema,
		/** Name of the volume in the service spec. */
		volume: slug,
		/** Where the workload mounts it; Kubernetes archives this directory from inside a pod. */
		mountPath: absPath,
		destination: BackupDestinationSchema,
		ageRecipient: z.string().min(1),
	}),
	z.object({
		kind: z.literal("volume.restore"),
		backupRunId: z.string().min(1),
		ref: WorkloadRefSchema,
		volume: slug,
		mountPath: absPath,
		source: BackupDestinationSchema,
		objectKey: z.string().min(1),
		ageIdentity: z.string().min(1),
		/** Digest and size of the stored object as the backup recorded them; the restore refuses a mismatch. */
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
		sizeBytes: z.number().int().min(1),
	}),
	z.object({ kind: z.literal("backup.probe"), destination: BackupDestinationSchema }),
	z.object({
		kind: z.literal("agent.update"),
		/** The release to move to. The agent refuses anything not newer than the version it runs. */
		version: SemverSchema,
		/** Name of the agent artifact in the signed manifest; the agent matches it against the manifest it verifies. */
		artifactName: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
		sizeBytes: z.number().int().min(1).max(RELEASE_ARTIFACT_MAX_BYTES.agent),
		sha256: z.string().regex(/^[0-9a-f]{64}$/),
		/** Download grant for `release.json`, `release.json.sig` and the artifact, bound to this node (see `AGENT_ROUTES.update`). */
		grantId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
	}),
	/**
	 * Uptime check from the node's vantage point. `allowPrivate` is decided by the control plane (the check is bound to
	 * a service on this node, or the organization allows private probes); the node still refuses metadata addresses.
	 */
	z.object({
		kind: z.literal("probe.run"),
		target: CheckConfigSchema,
		timeoutSec: z.number().int().min(1).max(UPTIME_TIMEOUT_MAX_SEC),
		allowPrivate: z.boolean(),
	}),
]);
export type Op = z.infer<typeof OpSchema>;
export type OpKind = Op["kind"];

export const SignedCommandSchema = z.object({
	v: z.literal(PROTOCOL_VERSION),
	id: z.string().min(1),
	agentId: z.string().min(1),
	issuedAt: z.number().int(),
	expiresAt: z.number().int(),
	nonce: z.string().min(16),
	op: OpSchema,
	sig: z.string().min(1),
});
export type SignedCommand = z.infer<typeof SignedCommandSchema>;
export type UnsignedCommand = Omit<SignedCommand, "sig">;

/** What a node answers to `workload.exec`. A command that timed out has `timedOut` set and exit code 124. */
export const ExecResultSchema = z.object({
	exitCode: z.number().int(),
	/** The end of stdout followed by stderr, scrubbed, at most `EXEC_OUTPUT_MAX_BYTES`. */
	outputTail: z.string().max(EXEC_OUTPUT_MAX_BYTES),
	/** True when output was dropped from the start to fit the cap. */
	truncated: z.boolean(),
	timedOut: z.boolean(),
	durationMs: z.number().int().min(0),
});
export type ExecResult = z.infer<typeof ExecResultSchema>;

/** What a node answers to `workload.release`. A command that timed out has `timedOut` set and exit code 124. */
export const ReleaseResultSchema = z.object({
	exitCode: z.number().int(),
	timedOut: z.boolean(),
	durationMs: z.number().int().min(0),
});
export type ReleaseResult = z.infer<typeof ReleaseResultSchema>;

export const NodeInfoSchema = z.object({
	hostname: z.string(),
	os: z.string(),
	arch: z.string(),
	cpus: z.number().int(),
	memoryMiB: z.number().int(),
	runtimeVersion: z.string(),
	clusterName: z.string().optional(),
	kubernetesVersion: z.string().optional(),
});
export type NodeInfo = z.infer<typeof NodeInfoSchema>;

export const ScanResultSchema = z.object({
	critical: z.number().int(),
	high: z.number().int(),
	medium: z.number().int(),
	low: z.number().int(),
	top: z
		.array(
			z.object({
				id: z.string(),
				pkg: z.string(),
				severity: z.string(),
				fixedVersion: z.string().optional(),
			}),
		)
		.max(50),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

export const HelloSchema = z.object({
	type: z.literal("hello"),
	protocol: z.literal(PROTOCOL_VERSION),
	agentId: z.string(),
	agentVersion: z.string(),
	runtime: RuntimeKindSchema,
	capabilities: z.array(AgentCapabilitySchema),
	info: NodeInfoSchema,
});

export const WorkloadMetricSchema = z.object({
	workloadId: z.string(),
	cpuPercent: z.number().min(0),
	memoryMiB: z.number().min(0),
	netRxBytes: z.number().min(0),
	netTxBytes: z.number().min(0),
});

export const HeartbeatSchema = z.object({
	type: z.literal("heartbeat"),
	ts: z.number().int(),
	node: z.object({
		cpuPercent: z.number().min(0),
		memoryUsedMiB: z.number().min(0),
		memoryTotalMiB: z.number().min(0),
		diskUsedGiB: z.number().min(0).optional(),
		diskTotalGiB: z.number().min(0).optional(),
		/** Bytes received and sent by the node since it booted: physical interfaces on a Linux Docker host, otherwise the sum of the workloads' counters. Absent when the agent cannot tell. */
		netRxBytes: z.number().min(0).optional(),
		netTxBytes: z.number().min(0).optional(),
	}),
	workloads: z.array(WorkloadMetricSchema).max(1000),
	statuses: z.array(WorkloadStatusSchema).max(1000),
});

export const ResultSchema = z.discriminatedUnion("ok", [
	z.object({
		type: z.literal("result"),
		commandId: z.string(),
		ok: z.literal(true),
		data: z.unknown().optional(),
	}),
	z.object({
		type: z.literal("result"),
		commandId: z.string(),
		ok: z.literal(false),
		error: z.object({ code: z.string(), message: z.string().max(4000) }),
	}),
]);

export const EventSchema = z.discriminatedUnion("event", [
	z.object({
		type: z.literal("event"),
		event: z.literal("release.log"),
		releaseId: z.string(),
		ts: z.number().int(),
		line: z.string().max(8192),
	}),
	z.object({
		type: z.literal("event"),
		event: z.literal("job.log"),
		jobId: z.string(),
		ts: z.number().int(),
		line: z.string().max(8192),
	}),
	z.object({
		type: z.literal("event"),
		event: z.literal("workload.status"),
		status: WorkloadStatusSchema,
	}),
	z.object({
		type: z.literal("event"),
		event: z.literal("stream.data"),
		streamId: z.string(),
		seq: z.number().int(),
		channel: z.enum(["stdout", "stderr"]),
		data: z.string().max(1024 * 1024),
	}),
	z.object({
		type: z.literal("event"),
		event: z.literal("stream.end"),
		streamId: z.string(),
		reason: z.string().max(500),
	}),
	z.object({
		type: z.literal("event"),
		event: z.literal("build.log"),
		buildId: z.string(),
		ts: z.number().int(),
		line: z.string().max(8192),
	}),
	z.object({
		type: z.literal("event"),
		event: z.literal("access.log"),
		/** Finished requests from the node's edge proxy, oldest first. */
		records: z.array(AccessRecordSchema).min(1).max(ACCESS_BATCH_MAX),
		/** Records the agent dropped since its previous event (rate limit or a full buffer). */
		dropped: z.number().int().min(0).max(1_000_000_000),
	}),
]);

export const AgentMessageSchema = z.union([
	HelloSchema,
	HeartbeatSchema,
	ResultSchema,
	EventSchema,
]);
export type AgentMessage = z.infer<typeof AgentMessageSchema>;
export type AgentEvent = z.infer<typeof EventSchema>;
export type AgentResult = z.infer<typeof ResultSchema>;
export type AgentHello = z.infer<typeof HelloSchema>;
export type AgentHeartbeat = z.infer<typeof HeartbeatSchema>;

/** Control plane to agent frames other than signed commands. */
export const StreamInputSchema = z.object({
	type: z.literal("stream.input"),
	streamId: z.string(),
	data: z.string().max(64 * 1024),
});
export const ControlMessageSchema = z.union([
	z.object({ type: z.literal("command"), command: SignedCommandSchema }),
	StreamInputSchema,
	z.object({
		type: z.literal("stream.resize"),
		streamId: z.string(),
		cols: z.number().int(),
		rows: z.number().int(),
	}),
]);
export type ControlMessage = z.infer<typeof ControlMessageSchema>;

export const JoinTokenPayloadSchema = z.object({
	gateway: z.url(),
	enrollUrl: z.url(),
	caSha256: z.string().regex(/^[a-f0-9]{64}$/),
	secret: z.string().min(32),
});
export type JoinTokenPayload = z.infer<typeof JoinTokenPayloadSchema>;
export const JOIN_TOKEN_PREFIX = "wcws_join_v1.";

export const EnrollRequestSchema = z.object({
	secret: z.string().min(32),
	csrPem: z.string().min(1).max(8192),
	hostname: z.string().min(1).max(255),
	runtime: RuntimeKindSchema,
});
export const EnrollResponseSchema = z.object({
	agentId: z.string(),
	certPem: z.string(),
	caPem: z.string(),
	commandSigningPublicKeyPem: z.string(),
	gatewayUrl: z.url(),
});
export type EnrollRequest = z.infer<typeof EnrollRequestSchema>;
export type EnrollResponse = z.infer<typeof EnrollResponseSchema>;

/** Paths the control plane serves for agents. */
export const AGENT_ROUTES = {
	enroll: "/agent/enroll",
	connect: "/agent/connect",
	/** `GET /agent/upload/<grantId>` streams an uploaded source to the node the grant was issued for. */
	upload: "/agent/upload",
	/** `GET /agent/update/<grantId>/<release.json|release.json.sig|artifact>` streams a verified release file to the node the grant was issued for. */
	update: "/agent/update",
	/** `GET /agent/dump/<grantId>` streams an uploaded database dump to the node the grant was issued for. */
	dump: "/agent/dump",
} as const;
