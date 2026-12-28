import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { getLogger } from "@wcws/logger";
import { type ImportJobSpec, type JobHooks, LABELS } from "@wcws/runtime";
import {
	AppError,
	IMPORT_DUMP_FILE,
	type ImportJobResult,
	JOB_RESULT_MARKER,
	JOB_RESULT_MAX_LINE_CHARS,
	JOB_RESULT_MAX_LINES,
} from "@wcws/shared";
import { COMPONENTS, DOCKER_LABELS } from "./constants";
import {
	buildImportContainerOptions,
	dumpVolumeName,
	IMPORT_GID,
	IMPORT_UID,
	importVolumeName,
} from "./container-spec";
import { type Engine, errorMessage, throwIfAborted } from "./engine";
import { runJobContainer } from "./release";
import { tarOfStream } from "./tar";

const log = getLogger("runtime-docker");

/** Exit code a killed container reports (SIGKILL). */
const KILLED_EXIT_CODE = 137;
const CHOWN_TIMEOUT_MS = 60_000;
/** Environment variables whose values are credentials, by name; their values are removed from the output. */
const SECRET_ENV_NAME = /PASS|SECRET|TOKEN|KEY|URI|URL/i;

const RESULT_PREFIX = `${JOB_RESULT_MARKER} `;

/** Hands a new work volume to the user the job runs as; a new named volume is owned by root. */
async function prepareWorkVolume(engine: Engine, spec: ImportJobSpec): Promise<string> {
	const name = importVolumeName(spec.jobId);
	const created = await engine.ensureVolume(name, {
		[LABELS.managed]: "true",
		[DOCKER_LABELS.component]: COMPONENTS.importVolume,
		[DOCKER_LABELS.jobId]: spec.jobId,
	});
	if (!created) return name;
	const result = await engine.runJob({
		cmd: ["chown", "-R", `${IMPORT_UID}:${IMPORT_GID}`, "/mnt"],
		user: "0:0",
		capAdd: ["CHOWN"],
		mounts: [{ Type: "volume", Source: name, Target: "/mnt", ReadOnly: false }],
		timeoutMs: CHOWN_TIMEOUT_MS,
	});
	if (result.exitCode !== 0) {
		throw new AppError("RUNTIME_ERROR", `Could not prepare the work volume: ${result.output}`);
	}
	return name;
}

type DumpSpec = NonNullable<ImportJobSpec["dump"]>;

/**
 * Makes the dump volume ready for the job. With `fetch` the file is streamed into a new volume, readable by the user
 * the job runs as and by nobody for writing; the stream itself fails when its bytes are not the announced ones, and
 * that failure is what the caller sees. Without `fetch` an earlier phase put the file there, and a volume that is
 * missing means it is gone.
 */
async function prepareDumpVolume(
	engine: Engine,
	spec: ImportJobSpec,
	dump: DumpSpec,
	hooks: JobHooks,
	signal: AbortSignal,
): Promise<void> {
	const name = dumpVolumeName(dump.volumeId);
	const created = await engine.ensureVolume(name, {
		[LABELS.managed]: "true",
		[DOCKER_LABELS.component]: COMPONENTS.importVolume,
		[DOCKER_LABELS.jobId]: spec.jobId,
	});
	if (!dump.fetch) {
		if (created) throw new AppError("NOT_FOUND", "The dump file is no longer on this server.");
		return;
	}
	hooks.onLog(`Fetching the dump file (${dump.fetch.sizeBytes} bytes).`);
	const source = await dump.fetch.open(signal);
	const tar = Readable.from(
		tarOfStream(
			{
				name: IMPORT_DUMP_FILE,
				mode: 0o440,
				uid: IMPORT_UID,
				gid: IMPORT_GID,
				size: dump.fetch.sizeBytes,
			},
			source,
		),
		{ objectMode: false },
	);
	let failure: unknown = null;
	tar.once("error", (err) => {
		failure = err;
	});
	const onAbort = () => tar.destroy(new AppError("INTERNAL", "The import was cancelled."));
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	try {
		await engine.putArchive(name, tar);
	} catch (err) {
		throw failure ?? err;
	} finally {
		signal.removeEventListener("abort", onAbort);
		tar.destroy();
		source.destroy();
	}
	if (failure) throw failure;
	hooks.onLog("The dump file arrived complete.");
}

/**
 * Runs one phase of a database import: fetches the dump file when the phase brings one, pulls the pinned client image
 * if the node lacks it, prepares the work volume when the phase needs one, runs the container and removes it. Lines
 * that start with the result marker are not logged; they are returned in order. `cancel` is the job's own abort
 * signal: when it fires the container is killed and the result says `canceled`, while an abort of `hooks.signal`
 * (the agent shutting down, the link dropping) still throws. A dump volume is removed on the way out unless the
 * phase was told to keep it and succeeded.
 */
export async function runImportJob(
	engine: Engine,
	spec: ImportJobSpec,
	hooks: JobHooks,
	cancel: AbortSignal,
): Promise<ImportJobResult> {
	const started = Date.now();
	throwIfAborted(hooks.signal);
	const signal = AbortSignal.any([hooks.signal, cancel]);
	const results: string[] = [];
	const intercept = (line: string): boolean => {
		if (!line.startsWith(RESULT_PREFIX)) return false;
		if (results.length < JOB_RESULT_MAX_LINES) {
			results.push(
				line.slice(RESULT_PREFIX.length, RESULT_PREFIX.length + JOB_RESULT_MAX_LINE_CHARS),
			);
		}
		return true;
	};
	const elapsed = () => Math.max(0, Date.now() - started);

	let keepDump = false;
	try {
		if (spec.dump) await prepareDumpVolume(engine, spec, spec.dump, hooks, signal);
		if (!(await engine.imageExists(spec.image))) {
			await engine.pullImage(spec.image, { onProgress: hooks.onLog, signal });
		}
		const volume = spec.workVolume ? await prepareWorkVolume(engine, spec) : null;
		const options = buildImportContainerOptions(
			spec,
			`wcws-import-${spec.phase}-${randomBytes(5).toString("hex")}`,
		);
		const run = await runJobContainer(engine, options, {
			timeoutSec: spec.timeoutSec,
			signal,
			onLog: hooks.onLog,
			secretValues: Object.entries(spec.env)
				.filter(([name]) => SECRET_ENV_NAME.test(name))
				.map(([, value]) => value),
			what: "import",
			intercept,
		});
		keepDump = spec.dump?.keep === true && run.exitCode === 0 && !run.timedOut;
		return {
			exitCode: run.exitCode,
			timedOut: run.timedOut,
			canceled: false,
			durationMs: run.durationMs,
			results,
			volume,
		};
	} catch (err) {
		if (!cancel.aborted || hooks.signal.aborted) throw err;
		return {
			exitCode: KILLED_EXIT_CODE,
			timedOut: false,
			canceled: true,
			durationMs: elapsed(),
			results,
			volume: spec.workVolume ? importVolumeName(spec.jobId) : null,
		};
	} finally {
		if (spec.dump && !keepDump) {
			const name = dumpVolumeName(spec.dump.volumeId);
			await engine.removeVolume(name).catch((err: unknown) => {
				log.warn({ volume: name, err: errorMessage(err) }, "could not remove a dump volume");
			});
		}
	}
}

/** Kills the containers of a job that nothing in this process is tracking (left by an earlier agent process). */
export async function killJobContainers(engine: Engine, jobId: string): Promise<boolean> {
	const found = await engine.docker.listContainers({
		filters: { label: [`${DOCKER_LABELS.jobId}=${jobId}`] },
	});
	await Promise.all(
		found.map((c) =>
			engine.docker
				.getContainer(c.Id)
				.kill()
				.catch(() => undefined),
		),
	);
	return found.length > 0;
}
