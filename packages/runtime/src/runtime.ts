import type { Readable } from "node:stream";
import type {
	DeliveredDnsProvider,
	DesiredWorkload,
	ImportJobResult,
	ImportPhase,
	NodeInfo,
	NodeResources,
	PruneResult,
	PruneTargets,
	ReleaseResult,
	RuntimeKind,
	WorkloadContainer,
	WorkloadRef,
	WorkloadStatus,
} from "@wcws/shared";

export type LogChunk = { channel: "stdout" | "stderr"; text: string };

/** An image of the node's engine: its id, the registry digests (`sha256:...`) it carries and the repository it says it was built from. */
export type LocalImageInfo = { id: string; digests: string[]; sourceLabel: string | null };

export type WorkloadMetric = {
	workloadId: string;
	cpuPercent: number;
	memoryMiB: number;
	netRxBytes: number;
	netTxBytes: number;
};

export interface ExecSession {
	readonly output: AsyncIterable<LogChunk>;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	close(): void;
}

export type ExecStream = {
	stdout: Readable;
	wait(): Promise<{ exitCode: number; stderr: string }>;
};

export type ApplyHooks = {
	/** Called as the rollout progresses; also drives deployment log lines. */
	onProgress(message: string): void;
	signal: AbortSignal;
};

export type ReleaseHooks = {
	/** One line of the command's output (stdout and stderr merged), or of the pull that precedes it. Not redacted by the caller. */
	onLog(line: string): void;
	signal: AbortSignal;
};

/** What a node needs to run one phase of a database import. Secrets travel in `env` only. */
export type ImportJobSpec = {
	jobId: string;
	phase: ImportPhase;
	ref: WorkloadRef;
	image: string;
	command: readonly string[];
	env: Readonly<Record<string, string>>;
	/** `host:address` pairs for the container's hosts file. */
	extraHosts: readonly string[];
	workVolume: boolean;
	/**
	 * The dump file of an import from an upload, in a volume of its own named after `volumeId` and mounted read-only
	 * at `IMPORT_DUMP_DIR`. With `fetch` the driver creates the volume and writes the stream into it as
	 * `IMPORT_DUMP_FILE` before the container starts (the stream fails when its bytes are not the announced ones);
	 * without it the volume must already hold the file. The volume outlives the job only when `keep` is set and the
	 * container exits 0; in every other case the driver removes it.
	 */
	dump?: {
		volumeId: string;
		keep: boolean;
		fetch?: { sizeBytes: number; open(signal: AbortSignal): Promise<Readable> };
	};
	memoryMiB: number;
	timeoutSec: number;
};

export type JobHooks = {
	/** One line of the job's output (stdout and stderr merged), or of the image pull. The caller redacts. */
	onLog(line: string): void;
	signal: AbortSignal;
};

/** A volume of a workload: its name in the spec and where the workload mounts it. */
export type VolumeTarget = { name: string; mountPath: string };

export type VolumeRestoreOptions = {
	signal: AbortSignal;
	/**
	 * Called once the whole archive has been read. A Docker volume has not been touched yet at that point, so
	 * throwing from it abandons the restore; Kubernetes extracts while it reads and calls it afterwards.
	 */
	verify?: () => void | Promise<void>;
};

export type IngressOptions = {
	httpPort: number;
	httpsPort: number;
	acmeEmail?: string;
	/** DNS-01 providers with credentials, one per kind. Docker only: they become environment variables of the edge proxy. */
	dnsProviders?: readonly DeliveredDnsProvider[];
};

/** A host the waker answers for while a workload sleeps, with how the edge proxy serves it. */
export type SleepHost = { host: string; path: string; https: boolean; wildcard: boolean };

/** A workload that sleeps on this node: what the waker may wake, and for which hosts. */
export type SleepTarget = {
	ref: WorkloadRef;
	hosts: SleepHost[];
	wakeTimeoutSec: number;
};

/** Where the waker listens on the node and the URL the edge proxy dials to reach it. */
export type WakerAddress = { bindHost: string; proxyUrl: string };

/** Where the waker sends a request once its workload is awake: the node's own edge proxy, never anything else. */
export type EdgeEndpoint = { host: string; httpPort: number; httpsPort: number };

/**
 * Scale-to-zero support of a driver. A driver that cannot route a sleeping workload to a waker leaves
 * `Runtime.sleep` undefined and the node does not advertise the `sleep` capability.
 */
export interface SleepSupport {
	/** Pick the bind address for the waker. Throws while the edge network does not exist yet. */
	wakerAddress(port: number): Promise<WakerAddress>;
	/** The waker listens at `proxyUrl`: routes of sleeping workloads point there from now on. */
	attach(proxyUrl: string): void;
	/** Workloads that are asleep or may sleep on this node, read from the engine (the source of truth). */
	sleepers(): Promise<SleepTarget[]>;
	/**
	 * Bring a sleeping workload back to the count it was deployed to wake to and wait until it serves. A workload
	 * that is not asleep is left alone: this is what the waker calls, and it must never change a running service.
	 */
	wake(ref: WorkloadRef, hooks: ApplyHooks): Promise<WorkloadStatus>;
	edge(): Promise<EdgeEndpoint>;
}

/**
 * One contract, two drivers (Docker Engine and Kubernetes). Drivers talk to
 * their engine through typed APIs only. They never build shell command lines.
 */
export interface Runtime {
	readonly kind: RuntimeKind;
	info(): Promise<NodeInfo>;
	/** Idempotently ensure shared infrastructure exists (networks, ingress controller). */
	prepare(ingress: IngressOptions): Promise<void>;
	/**
	 * Upkeep the driver wants while the agent runs, until `signal` aborts. The Docker driver uses it to re-attach an
	 * external edge proxy that was recreated underneath it. Absent when there is nothing to do.
	 */
	maintain?(signal: AbortSignal): Promise<void>;
	/**
	 * What the engine knows about the image a workload runs, without contacting any registry: the digests in its
	 * RepoDigests and its `org.opencontainers.image.source` label. With `ref` and a running container it describes
	 * the image that container was started from; otherwise the node's copy of `image`. Absent where the driver has
	 * no local image store (Kubernetes), which is why the agent then lacks the `imageCheck` capability.
	 */
	inspectImage?(image: string, ref?: WorkloadRef): Promise<LocalImageInfo>;
	/**
	 * Converge the workload to `desired`, honouring `spec.strategy`. Resolves with the final
	 * status and throws if the rollout failed and was rolled back (the error message
	 * explains why; the previous revision is left running).
	 *
	 * A canary with a traffic policy (`strategy.slo`) runs in hold mode: the canary replicas start next to the
	 * stable ones, receive no traffic, and `apply` returns once they are healthy with `status.canary` set. It never
	 * promotes by itself; the caller drives the rollout with the three canary methods below. A workload that cannot
	 * hold a canary (nothing is running yet, no public domain) is deployed normally and the status has no `canary`.
	 */
	apply(desired: DesiredWorkload, hooks: ApplyHooks): Promise<WorkloadStatus>;
	/** Held canary only: send `percent` (0 to 99) of the traffic to the canary and the rest to the stable revision. */
	canarySetWeight(ref: WorkloadRef, percent: number): Promise<WorkloadStatus>;
	/** Held canary only: send everything to the canary, drain and remove the previous revision. */
	canaryPromote(ref: WorkloadRef, hooks: ApplyHooks): Promise<WorkloadStatus>;
	/** Held canary only: send everything back to the stable revision and remove the canary. Safe to repeat. */
	canaryAbort(ref: WorkloadRef): Promise<WorkloadStatus>;
	/**
	 * Run exactly `replicas` replicas of the revision that is serving, without creating a revision, and keep routing
	 * consistent. Zero puts a workload that was deployed with `scaling.sleep` to sleep: its hosts go to the waker.
	 * Resolves once the replicas are healthy and serving.
	 */
	scale(ref: WorkloadRef, replicas: number, hooks: ApplyHooks): Promise<WorkloadStatus>;
	/** Scale-to-zero support; absent when the driver cannot route a sleeping workload to a waker. */
	readonly sleep?: SleepSupport;
	remove(ref: WorkloadRef, opts: { purgeVolumes: boolean }): Promise<void>;
	restart(ref: WorkloadRef): Promise<void>;
	stop(ref: WorkloadRef): Promise<void>;
	status(refs: WorkloadRef[]): Promise<WorkloadStatus[]>;
	/**
	 * Output of the workload's containers: those of the serving revision merged, or the one `containerId` names
	 * (any container of the workload). With `timestamps` every line starts with the engine's RFC 3339 timestamp,
	 * and `since` (unix seconds) leaves out older lines. A driver that cannot do either ignores it.
	 */
	logs(
		ref: WorkloadRef,
		opts: {
			tail: number;
			follow: boolean;
			signal: AbortSignal;
			containerId?: string;
			since?: number;
			timestamps?: boolean;
		},
	): AsyncIterable<LogChunk>;
	/** Containers of the workload: serving replicas first, then a held canary, then older revisions. Empty when the driver has none to name. */
	containers(ref: WorkloadRef): Promise<WorkloadContainer[]>;
	exec(
		ref: WorkloadRef,
		command: string[],
		opts: { cols: number; rows: number },
	): Promise<ExecSession>;
	/**
	 * Run a command (no TTY) inside a workload and stream its stdout. Used by backups so
	 * large dumps never sit in memory. `wait()` resolves once the process exits.
	 */
	execStream(
		ref: WorkloadRef,
		command: string[],
		opts?: { stdin?: Readable | Buffer; env?: Record<string, string> },
	): Promise<ExecStream>;
	/**
	 * Run `command` once in a short-lived container made from `desired.image` with the workload's environment,
	 * network, user, limits and read-write volumes, and no ports and no restart policy, then remove the container.
	 * It never touches the containers that serve the workload. A command that runs past `timeoutSec` is killed and
	 * reported with `timedOut` and exit code 124; a command that fails is a normal result with its exit code. A
	 * driver that cannot do this throws `AppError("BAD_REQUEST")` saying so.
	 */
	release(
		desired: DesiredWorkload,
		opts: { command: readonly string[]; timeoutSec: number } & ReleaseHooks,
	): Promise<ReleaseResult>;
	/**
	 * Run one phase of a database import: a short-lived container made from `spec.image` that joins the network of
	 * `spec.ref`'s environment, with a locked-down profile, no published ports and no restart policy, then remove it.
	 * `spec.extraHosts` pin the source host to the address the caller already checked. `onLog` gets the output line
	 * by line, without the structured result lines, which are returned. A job that runs past its timeout is killed
	 * and reported with `timedOut`; one that `cancelJob` killed is reported with `canceled`. A driver that cannot do
	 * this throws `AppError("BAD_REQUEST")` saying so.
	 */
	importJob(spec: ImportJobSpec, hooks: JobHooks): Promise<ImportJobResult>;
	/** Kill the container of a job by its id, wherever in its lifetime it is. True when one was running. */
	cancelJob(jobId: string): Promise<boolean>;
	/**
	 * Engine objects (containers, images, volumes, networks) and disk usage of the node; Kubernetes reports a
	 * namespace, pod and volume claim summary instead.
	 */
	resources(): Promise<NodeResources>;
	/**
	 * Remove unused resources of the named kinds. Only resources carrying the Berth managed label are ever
	 * removed. With `dryRun` nothing is removed and the result lists what would be. A driver that cannot prune
	 * throws `AppError("BAD_REQUEST")` saying so.
	 */
	prune(opts: {
		targets: PruneTargets;
		dryRun: boolean;
		/** Required for `unusedVolumes` unless `dryRun`. */
		confirm: boolean;
		signal: AbortSignal;
	}): Promise<PruneResult>;
	/**
	 * The contents of one named volume of a workload as a tar stream, produced by a minimal-privilege helper
	 * that never writes to the volume. The stream errors if the archive could not be produced completely, so a
	 * consumer never stores a truncated archive as complete.
	 */
	volumeArchive(
		ref: WorkloadRef,
		volume: VolumeTarget,
		opts: { signal: AbortSignal },
	): Promise<Readable>;
	/**
	 * Replace the contents of a volume with a tar stream. The stream is validated while it is read (no absolute
	 * or climbing paths, no writes below links, no devices); a Docker volume is filled in a scratch volume first
	 * and only swapped in once the whole archive was read, and the volume must not be in use.
	 */
	volumeRestore(
		ref: WorkloadRef,
		volume: VolumeTarget,
		tar: Readable,
		opts: VolumeRestoreOptions,
	): Promise<void>;
	metrics(): Promise<WorkloadMetric[]>;
	/**
	 * Lines of the edge proxy's JSON access log, new lines only, until `signal` aborts. Docker follows the rotating
	 * file the proxy writes in the agent's data directory, Kubernetes follows the ingress controller's pod logs.
	 * Lines are raw: the caller parses them and keeps only the fields it needs. A line may not be an access log
	 * record at all (Kubernetes shares the stream with the controller's own log).
	 */
	accessLog(opts: { signal: AbortSignal }): AsyncIterable<string>;
	ping(): Promise<void>;
}
