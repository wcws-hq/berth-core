import type { Readable } from "node:stream";
import type {
	ApplyHooks,
	ExecSession,
	ExecStream,
	ImportJobSpec,
	IngressOptions,
	JobHooks,
	LocalImageInfo,
	LogChunk,
	ReleaseHooks,
	Runtime,
	VolumeRestoreOptions,
	VolumeTarget,
	WorkloadMetric,
} from "@wcws/runtime";
import type {
	DesiredWorkload,
	ImportJobResult,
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

export type Call = { method: string; args: unknown[] };

type LogOptions = {
	tail: number;
	follow: boolean;
	signal: AbortSignal;
	containerId?: string;
	since?: number;
	timestamps?: boolean;
};

export type ExecHandler = (
	ref: WorkloadRef,
	command: string[],
	opts: { stdin?: Readable | Buffer; env?: Record<string, string> } | undefined,
) => Promise<ExecStream>;

/** A push-based async iterable the test feeds by hand. */
export class Feed<T> implements AsyncIterable<T> {
	private readonly queue: T[] = [];
	private waiter: ((r: IteratorResult<T>) => void) | null = null;
	private done = false;

	push(item: T): void {
		if (this.waiter) {
			const w = this.waiter;
			this.waiter = null;
			w({ value: item, done: false });
		} else this.queue.push(item);
	}

	end(): void {
		this.done = true;
		if (this.waiter) {
			const w = this.waiter;
			this.waiter = null;
			w({ value: undefined, done: true });
		}
	}

	[Symbol.asyncIterator](): AsyncIterator<T> {
		return {
			next: () => {
				const item = this.queue.shift();
				if (item !== undefined) return Promise.resolve({ value: item, done: false });
				if (this.done) return Promise.resolve({ value: undefined, done: true });
				return new Promise((resolve) => {
					this.waiter = resolve;
				});
			},
			return: () => {
				this.end();
				return Promise.resolve({ value: undefined, done: true });
			},
		};
	}
}

export class FakeExecSession implements ExecSession {
	readonly feed = new Feed<LogChunk>();
	readonly writes: string[] = [];
	readonly resizes: Array<[number, number]> = [];
	closed = false;

	get output(): AsyncIterable<LogChunk> {
		return this.feed;
	}

	write(data: string): void {
		this.writes.push(data);
	}

	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
	}

	close(): void {
		this.closed = true;
		this.feed.end();
	}
}

export function runningStatus(
	workloadId: string,
	revisionId?: string,
	replicas = 1,
): WorkloadStatus {
	return {
		workloadId,
		revisionId,
		phase: "running",
		readyReplicas: replicas,
		desiredReplicas: replicas,
		updatedAt: new Date(0).toISOString(),
	};
}

/** Records every call; behaviour is replaced per test by assigning the `*Impl` members. */
export class FakeRuntime implements Runtime {
	kind: RuntimeKind = "docker";
	calls: Call[] = [];
	infoImpl: () => Promise<NodeInfo> = async () => ({
		hostname: "fake-node",
		os: "linux",
		arch: "arm64",
		cpus: 4,
		memoryMiB: 8192,
		runtimeVersion: "fake-1.0",
	});
	applyImpl: (d: DesiredWorkload, hooks: ApplyHooks) => Promise<WorkloadStatus> = async (d) =>
		runningStatus(d.workloadId, d.revisionId, d.spec.replicas);
	statusImpl: (refs: WorkloadRef[]) => Promise<WorkloadStatus[]> = async (refs) =>
		refs.map((r) => runningStatus(r.workloadId));
	metricsImpl: () => Promise<WorkloadMetric[]> = async () => [];
	resourcesImpl: () => Promise<NodeResources> = async () => ({
		runtime: "docker",
		truncated: false,
		containers: [],
		images: [],
		volumes: [],
		networks: [],
		disk: null,
		kubernetes: null,
	});
	pruneImpl: (opts: {
		targets: PruneTargets;
		dryRun: boolean;
		confirm: boolean;
		signal: AbortSignal;
	}) => Promise<PruneResult> = async (opts) => ({
		dryRun: opts.dryRun,
		reclaimedBytes: 0,
		measured: false,
		images: [],
		containers: [],
		volumes: [],
		buildCache: null,
		failed: [],
		truncated: false,
	});
	volumeArchiveImpl: (ref: WorkloadRef, volume: VolumeTarget) => Promise<Readable> = async () => {
		throw new Error("volumeArchive not configured");
	};
	volumeRestoreImpl: (
		ref: WorkloadRef,
		volume: VolumeTarget,
		tar: Readable,
		opts: VolumeRestoreOptions,
	) => Promise<void> = async () => {
		throw new Error("volumeRestore not configured");
	};
	logsImpl: (ref: WorkloadRef, opts: LogOptions) => AsyncIterable<LogChunk> = () =>
		new Feed<LogChunk>();
	containersImpl: (ref: WorkloadRef) => Promise<WorkloadContainer[]> = async () => [];
	execImpl: (ref: WorkloadRef, command: string[]) => Promise<ExecSession> = async () =>
		new FakeExecSession();
	execStreamImpl: ExecHandler = async () => {
		throw new Error("execStream not configured");
	};
	removeImpl: (ref: WorkloadRef) => Promise<void> = async () => undefined;
	releaseImpl: (
		desired: DesiredWorkload,
		opts: { command: readonly string[]; timeoutSec: number } & ReleaseHooks,
	) => Promise<ReleaseResult> = async () => ({ exitCode: 0, timedOut: false, durationMs: 1 });
	importJobImpl: (spec: ImportJobSpec, hooks: JobHooks) => Promise<ImportJobResult> = async () => ({
		exitCode: 0,
		timedOut: false,
		canceled: false,
		durationMs: 1,
		results: [],
		volume: null,
	});
	cancelJobImpl: (jobId: string) => Promise<boolean> = async () => true;
	inspectImageImpl: (image: string, ref?: WorkloadRef) => Promise<LocalImageInfo> = async () => ({
		id: "sha256:fakeimage",
		digests: [],
		sourceLabel: null,
	});

	private record(method: string, ...args: unknown[]): void {
		this.calls.push({ method, args });
	}

	callsTo(method: string): Call[] {
		return this.calls.filter((c) => c.method === method);
	}

	info(): Promise<NodeInfo> {
		this.record("info");
		return this.infoImpl();
	}

	async prepare(ingress: IngressOptions): Promise<void> {
		this.record("prepare", ingress);
	}

	apply(desired: DesiredWorkload, hooks: ApplyHooks): Promise<WorkloadStatus> {
		this.record("apply", desired);
		return this.applyImpl(desired, hooks);
	}

	async canarySetWeight(ref: WorkloadRef, percent: number): Promise<WorkloadStatus> {
		this.record("canarySetWeight", ref, percent);
		return runningStatus(ref.workloadId);
	}

	async canaryPromote(ref: WorkloadRef, _hooks: ApplyHooks): Promise<WorkloadStatus> {
		this.record("canaryPromote", ref);
		return runningStatus(ref.workloadId);
	}

	async canaryAbort(ref: WorkloadRef): Promise<WorkloadStatus> {
		this.record("canaryAbort", ref);
		return runningStatus(ref.workloadId);
	}

	scaleImpl: (ref: WorkloadRef, replicas: number) => Promise<WorkloadStatus> = async (
		ref,
		replicas,
	) => runningStatus(ref.workloadId, undefined, replicas);

	scale(ref: WorkloadRef, replicas: number, _hooks: ApplyHooks): Promise<WorkloadStatus> {
		this.record("scale", ref, replicas);
		return this.scaleImpl(ref, replicas);
	}

	async remove(ref: WorkloadRef, opts: { purgeVolumes: boolean }): Promise<void> {
		this.record("remove", ref, opts);
		await this.removeImpl(ref);
	}

	async restart(ref: WorkloadRef): Promise<void> {
		this.record("restart", ref);
	}

	async stop(ref: WorkloadRef): Promise<void> {
		this.record("stop", ref);
	}

	status(refs: WorkloadRef[]): Promise<WorkloadStatus[]> {
		this.record("status", refs);
		return this.statusImpl(refs);
	}

	logs(ref: WorkloadRef, opts: LogOptions): AsyncIterable<LogChunk> {
		const { signal: _signal, ...recorded } = opts;
		this.record("logs", ref, recorded);
		return this.logsImpl(ref, opts);
	}

	containers(ref: WorkloadRef): Promise<WorkloadContainer[]> {
		this.record("containers", ref);
		return this.containersImpl(ref);
	}

	exec(
		ref: WorkloadRef,
		command: string[],
		opts: { cols: number; rows: number },
	): Promise<ExecSession> {
		this.record("exec", ref, command, opts);
		return this.execImpl(ref, command);
	}

	execStream(
		ref: WorkloadRef,
		command: string[],
		opts?: { stdin?: Readable | Buffer; env?: Record<string, string> },
	): Promise<ExecStream> {
		this.record("execStream", ref, command, opts);
		return this.execStreamImpl(ref, command, opts);
	}

	release(
		desired: DesiredWorkload,
		opts: { command: readonly string[]; timeoutSec: number } & ReleaseHooks,
	): Promise<ReleaseResult> {
		this.record("release", desired, opts.command, opts.timeoutSec);
		return this.releaseImpl(desired, opts);
	}

	importJob(spec: ImportJobSpec, hooks: JobHooks): Promise<ImportJobResult> {
		this.record("importJob", spec);
		return this.importJobImpl(spec, hooks);
	}

	cancelJob(jobId: string): Promise<boolean> {
		this.record("cancelJob", jobId);
		return this.cancelJobImpl(jobId);
	}

	inspectImage(image: string, ref?: WorkloadRef): Promise<LocalImageInfo> {
		this.record("inspectImage", image, ref);
		return this.inspectImageImpl(image, ref);
	}

	resources(): Promise<NodeResources> {
		this.record("resources");
		return this.resourcesImpl();
	}

	prune(opts: {
		targets: PruneTargets;
		dryRun: boolean;
		confirm: boolean;
		signal: AbortSignal;
	}): Promise<PruneResult> {
		this.record("prune", { targets: opts.targets, dryRun: opts.dryRun, confirm: opts.confirm });
		return this.pruneImpl(opts);
	}

	volumeArchive(
		ref: WorkloadRef,
		volume: VolumeTarget,
		_opts: { signal: AbortSignal },
	): Promise<Readable> {
		this.record("volumeArchive", ref, volume);
		return this.volumeArchiveImpl(ref, volume);
	}

	volumeRestore(
		ref: WorkloadRef,
		volume: VolumeTarget,
		tar: Readable,
		opts: VolumeRestoreOptions,
	): Promise<void> {
		this.record("volumeRestore", ref, volume);
		return this.volumeRestoreImpl(ref, volume, tar, opts);
	}

	metrics(): Promise<WorkloadMetric[]> {
		this.record("metrics");
		return this.metricsImpl();
	}

	/** Lines a test pushes by hand; the feed ends when the caller's signal aborts. */
	readonly accessLogFeed = new Feed<string>();

	accessLog(opts: { signal: AbortSignal }): AsyncIterable<string> {
		this.record("accessLog");
		opts.signal.addEventListener("abort", () => this.accessLogFeed.end(), { once: true });
		return this.accessLogFeed;
	}

	async ping(): Promise<void> {
		this.record("ping");
	}
}

export async function collect(stream: Readable | Buffer | undefined): Promise<Buffer> {
	if (!stream) return Buffer.alloc(0);
	if (Buffer.isBuffer(stream)) return stream;
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
	return Buffer.concat(chunks);
}
