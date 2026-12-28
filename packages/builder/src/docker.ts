import type { Readable } from "node:stream";
import { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { AppError, type RegistryAuth } from "@wcws/shared";
import Docker from "dockerode";
import { getLimits } from "./limits";
import { isRecord, jsonLines, type LogSink } from "./util";

let client: Docker | undefined;

/** Connects through DOCKER_HOST or the default local socket on first use. */
export function getDocker(): Docker {
	client ??= new Docker();
	return client;
}

const SHA256_RE = /^sha256:[a-f0-9]{64}$/;

function eventError(event: Record<string, unknown>): string | undefined {
	if (typeof event.error === "string") return event.error;
	const detail = event.errorDetail;
	if (isRecord(detail) && typeof detail.message === "string") return detail.message;
	return undefined;
}

/**
 * Logs a pull/push progress event once per layer state change instead of once
 * per progress tick, which would flood the log.
 */
function progressLine(
	event: Record<string, unknown>,
	lastById: Map<string, string>,
): string | undefined {
	const status = typeof event.status === "string" ? event.status : undefined;
	if (status === undefined) return undefined;
	const id = typeof event.id === "string" ? event.id : "";
	if (lastById.get(id) === status) return undefined;
	lastById.set(id, status);
	return id ? `${id}: ${status}` : status;
}

export async function imageExists(docker: Docker, ref: string): Promise<boolean> {
	try {
		await docker.getImage(ref).inspect();
		return true;
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}

export function isNotFound(error: unknown): boolean {
	return isRecord(error) && error.statusCode === 404;
}

/** Pulls `ref` when it is not already present locally. */
export async function ensureImage(
	docker: Docker,
	ref: string,
	sink: LogSink,
	signal: AbortSignal,
): Promise<void> {
	if (await imageExists(docker, ref)) return;
	sink.line(`Pulling ${ref}`);
	const stream = (await docker.pull(ref, { abortSignal: signal })) as AsyncIterable<Buffer>;
	const seen = new Map<string, string>();
	for await (const event of jsonLines(stream)) {
		if (!isRecord(event)) continue;
		const err = eventError(event);
		if (err !== undefined)
			throw new AppError("RUNTIME_ERROR", `could not pull ${ref}: ${sink.scrub(err)}`);
		const line = progressLine(event, seen);
		if (line) sink.line(line);
	}
}

/** Same rule as `BuildConfigSchema.target`; the agent re-validates what the control plane sent. */
const BUILD_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type EngineBuild = {
	context: Readable;
	/** Fully qualified tag, `repository:tag`. */
	tag: string;
	/** Path of the Dockerfile inside the context. */
	dockerfile: string;
	buildArgs: Record<string, string>;
	/** Multi-stage build target; absent builds the last stage. */
	target?: string;
	/** Ignore cached layers (`nocache`). */
	noCache?: boolean;
	labels: Record<string, string>;
	signal: AbortSignal;
	sink: LogSink;
};

/**
 * Runs an Engine API build. Network mode is the default bridge, there is no
 * privileged or host-network option on this endpoint, and memory/CPU of the
 * build containers are capped.
 */
export async function engineBuild(docker: Docker, build: EngineBuild): Promise<void> {
	if (build.target !== undefined && !BUILD_TARGET_RE.test(build.target)) {
		throw new AppError("BAD_REQUEST", "the build target is not a valid stage name");
	}
	const limits = getLimits();
	const ctxFailure = new AbortController();
	build.context.once("error", (e: Error) => ctxFailure.abort(e));
	const signal = AbortSignal.any([build.signal, ctxFailure.signal]);

	let failure: string | undefined;
	try {
		const stream = (await docker.buildImage(build.context, {
			t: build.tag,
			...(build.target === undefined ? {} : { target: build.target }),
			...(build.noCache ? { nocache: true } : {}),
			dockerfile: build.dockerfile,
			buildargs: build.buildArgs,
			labels: build.labels,
			rm: true,
			forcerm: true,
			networkmode: "default",
			memory: limits.buildMemoryBytes,
			memswap: limits.buildMemoryBytes,
			cpuperiod: 100_000,
			cpuquota: limits.buildCpus * 100_000,
			abortSignal: signal,
		})) as AsyncIterable<Buffer>;
		const seen = new Map<string, string>();
		for await (const event of jsonLines(stream)) {
			if (!isRecord(event)) continue;
			failure ??= eventError(event);
			if (typeof event.stream === "string") {
				build.sink.write(event.stream);
				continue;
			}
			const line = progressLine(event, seen);
			if (line) build.sink.line(line);
		}
	} catch (error) {
		if (ctxFailure.signal.aborted && !build.signal.aborted) {
			throw new AppError("RUNTIME_ERROR", "could not read the build context", {
				cause: String(ctxFailure.signal.reason),
			});
		}
		throw error;
	} finally {
		build.sink.flush();
	}
	if (failure !== undefined) {
		throw new AppError("RUNTIME_ERROR", `image build failed: ${build.sink.scrub(failure)}`);
	}
}

export type PushRequest = {
	name: string;
	tag: string;
	auth?: RegistryAuth;
	signal: AbortSignal;
	sink: LogSink;
};

/** Pushes `name:tag` and returns the manifest digest reported by the registry push. */
export async function enginePush(docker: Docker, push: PushRequest): Promise<string> {
	const authconfig = push.auth
		? {
				username: push.auth.username,
				password: push.auth.password,
				serveraddress: push.auth.server,
			}
		: {};
	const stream = (await docker.getImage(push.name).push({
		tag: push.tag,
		authconfig,
		abortSignal: push.signal,
	})) as AsyncIterable<Buffer>;
	const seen = new Map<string, string>();
	let digest: string | undefined;
	try {
		for await (const event of jsonLines(stream)) {
			if (!isRecord(event)) continue;
			const err = eventError(event);
			if (err !== undefined)
				throw new AppError("RUNTIME_ERROR", `image push failed: ${push.sink.scrub(err)}`);
			if (isRecord(event.aux) && typeof event.aux.Digest === "string") digest = event.aux.Digest;
			const line = progressLine(event, seen);
			if (line) push.sink.line(line);
		}
	} finally {
		push.sink.flush();
	}
	if (digest === undefined) {
		const inspected = await docker.getImage(`${push.name}:${push.tag}`).inspect();
		const prefix = `${push.name}@`;
		digest = inspected.RepoDigests?.find((d) => d.startsWith(prefix))?.slice(prefix.length);
	}
	if (digest === undefined || !SHA256_RE.test(digest)) {
		throw new AppError(
			"RUNTIME_ERROR",
			"the registry did not report a manifest digest for the pushed image",
		);
	}
	return digest;
}

/** Writable that decodes bytes as UTF-8 (across chunk boundaries) and hands text to `onText`. */
export function textWritable(onText: (text: string) => void): Writable {
	const decoder = new StringDecoder("utf8");
	return new Writable({
		write(chunk: Buffer, _encoding, done) {
			onText(decoder.write(chunk));
			done();
		},
		final(done) {
			onText(decoder.end());
			done();
		},
	});
}

/**
 * Splits a non-TTY container log stream (Docker's 8-byte-framed multiplex
 * format) into stdout and stderr. Resolves when the stream ends.
 */
export function demuxContainerOutput(
	docker: Docker,
	stream: NodeJS.ReadableStream,
	stdout: Writable,
	stderr: Writable,
): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	docker.modem.demuxStream(stream, stdout, stderr);
	stream.once("end", resolve);
	stream.once("error", reject);
	return promise;
}
