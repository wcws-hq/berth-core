import { randomBytes } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { guardTar, VOLUME_POLICY } from "@wcws/archive";
import { getLogger } from "@wcws/logger";
import {
	isManagedLabels,
	LABELS,
	type VolumeRestoreOptions,
	type VolumeTarget,
	volumeName,
} from "@wcws/runtime";
import { AppError, type WorkloadRef } from "@wcws/shared";
import type Docker from "dockerode";
import { COMPONENTS, DOCKER_LABELS, HELPER_IMAGE } from "./constants";
import { type Engine, errorMessage, helperOptions, type JobSpec, throwIfAborted } from "./engine";

const log = getLogger("runtime-docker");

/** Where the helper sees the volume (read-only for a backup), and the scratch volume of a restore. */
const ARCHIVE_PATH = "/mnt/.";
const STAGE_MOUNT = "/mnt";
const SWAP_TIMEOUT_MS = 6 * 60 * 60_000;
/** A 32 MiB budget is OOM-killed (exit 137) by the page cache of a copy of a few hundred MiB; the swap must never be. */
const SWAP_MEMORY_MIB = 512;
/**
 * Volume data is owned by arbitrary uids and may be unreadable to them, so the copy needs the ownership, mode
 * (FSETID keeps setgid on directories) and permission-bypass capabilities, and nothing else.
 */
const SWAP_CAPS = ["CHOWN", "FOWNER", "FSETID", "DAC_OVERRIDE"];

/**
 * Helper for a backup: a created, never started container that mounts the volume read-only. The engine
 * reads the volume on its behalf (`GET /containers/{id}/archive`), so no process ever runs with the data:
 * no network, all capabilities dropped, read-only root, `no-new-privileges`, tiny memory budget.
 */
export function archiveHelperOptions(volume: string): Docker.ContainerCreateOptions {
	return helperOptions({
		cmd: ["true"],
		mounts: [{ Type: "volume", Source: volume, Target: STAGE_MOUNT, ReadOnly: true }],
		timeoutMs: 0,
	});
}

/** Helper that receives a restore: same lock-down, writable mount of the scratch volume only. */
export function stagingHelperOptions(scratch: string): Docker.ContainerCreateOptions {
	return helperOptions({
		cmd: ["true"],
		mounts: [{ Type: "volume", Source: scratch, Target: STAGE_MOUNT, ReadOnly: false }],
		timeoutMs: 0,
	});
}

/**
 * The two one-shot jobs that swap a validated scratch volume into the real one: empty it, then copy
 * the scratch contents over with ownership and modes. The scratch volume is mounted read-only.
 */
export function swapJobs(scratch: string, target: string, signal: AbortSignal): JobSpec[] {
	const dst: Docker.MountSettings = {
		Type: "volume",
		Source: target,
		Target: "/dst",
		ReadOnly: false,
	};
	// Both jobs mount the scratch volume, so it never looks unused to a prune while the swap is under way.
	const src: Docker.MountSettings = {
		Type: "volume",
		Source: scratch,
		Target: "/src",
		ReadOnly: true,
	};
	const common = {
		user: "0:0",
		capAdd: SWAP_CAPS,
		memoryMiB: SWAP_MEMORY_MIB,
		timeoutMs: SWAP_TIMEOUT_MS,
		signal,
	};
	return [
		{ ...common, cmd: ["find", "/dst", "-mindepth", "1", "-delete"], mounts: [dst, src] },
		{ ...common, cmd: ["cp", "-a", "/src/.", "/dst/"], mounts: [dst, src] },
	];
}

function scratchVolumeName(): string {
	return `wcws-restore-${randomBytes(6).toString("hex")}`;
}

type Deps = { engine: Engine };

/** The volume must exist on this node, carry the managed label and belong to this workload and spec volume. */
async function assertWorkloadVolume(
	{ engine }: Deps,
	ref: WorkloadRef,
	volume: VolumeTarget,
): Promise<string> {
	const name = volumeName(ref, volume.name);
	const info = await engine.docker
		.getVolume(name)
		.inspect()
		.catch((err: unknown) => {
			if (
				typeof err === "object" &&
				err !== null &&
				"statusCode" in err &&
				err.statusCode === 404
			) {
				throw new AppError(
					"NOT_FOUND",
					`Volume ${volume.name} does not exist on this node. Deploy the service first.`,
				);
			}
			throw err;
		});
	const labels: Record<string, string> = info.Labels ?? {};
	if (
		!isManagedLabels(labels) ||
		labels[LABELS.workloadId] !== ref.workloadId ||
		labels["wcws.io/volume"] !== volume.name
	) {
		throw new AppError("FORBIDDEN", `Volume ${volume.name} is not a data volume of this workload.`);
	}
	return name;
}

/** Volumes with a backup streaming or a restore swapping in this process. A swap empties the volume, so the two exclude each other. */
const archiving = new Map<string, number>();
const swapping = new Set<string>();

/** Removes a helper container without ever hiding the error that is being handled. */
async function discard(engine: Engine, id: string): Promise<void> {
	await engine.removeContainer(id).catch((err: unknown) => {
		log.warn({ container: id, err: errorMessage(err) }, "could not remove a volume helper");
	});
}

async function* bufferChunks(source: NodeJS.ReadableStream): AsyncGenerator<Buffer> {
	for await (const chunk of source) yield typeof chunk === "string" ? Buffer.from(chunk) : chunk;
}

/**
 * The engine's tar, checked as it streams: a stream that ends without the tar trailer (the engine gives up
 * mid-volume) or that holds something a restore would refuse (device, FIFO, setuid file) fails the backup
 * instead of being stored as one that looks complete.
 */
async function* verifiedTar(source: NodeJS.ReadableStream, volume: string): AsyncGenerator<Buffer> {
	try {
		yield* guardTar(bufferChunks(source), VOLUME_POLICY);
	} catch (err) {
		throw new AppError(
			"RUNTIME_ERROR",
			`Volume ${volume} cannot be backed up completely: ${errorMessage(err)}`,
		);
	}
}

/** Streams the volume as a tar. The helper container is removed when the stream ends, fails or is destroyed. */
export async function archiveVolume(
	deps: Deps,
	ref: WorkloadRef,
	volume: VolumeTarget,
	opts: { signal: AbortSignal },
): Promise<Readable> {
	const { engine } = deps;
	throwIfAborted(opts.signal);
	const name = await assertWorkloadVolume(deps, ref, volume);
	if (swapping.has(name)) {
		throw new AppError(
			"CONFLICT",
			`Volume ${volume.name} is being restored. Back it up when the restore has finished.`,
		);
	}
	archiving.set(name, (archiving.get(name) ?? 0) + 1);
	let container: Docker.Container | undefined;
	const finish = async (): Promise<void> => {
		const left = (archiving.get(name) ?? 1) - 1;
		if (left > 0) archiving.set(name, left);
		else archiving.delete(name);
		if (container) await discard(engine, container.id);
	};
	try {
		await engine.ensureImage(HELPER_IMAGE);
		container = await engine.docker.createContainer(archiveHelperOptions(name));
		const source = await container.getArchive({ path: ARCHIVE_PATH }).catch((err: unknown) => {
			throw new AppError(
				"RUNTIME_ERROR",
				`Could not read volume ${volume.name}: ${errorMessage(err)}`,
			);
		});
		const checked = Readable.from(verifiedTar(source, volume.name), { objectMode: false });
		const out = new PassThrough();
		const onAbort = () => out.destroy(new AppError("INTERNAL", "The volume backup was cancelled."));
		opts.signal.addEventListener("abort", onAbort, { once: true });
		if (opts.signal.aborted) onAbort();
		pipeline(checked, out)
			.catch(() => undefined)
			.finally(() => {
				opts.signal.removeEventListener("abort", onAbort);
				void finish();
			});
		return out;
	} catch (err) {
		await finish();
		throw err;
	}
}

async function assertQuiesced({ engine }: Deps, name: string, volume: string): Promise<void> {
	const users = await engine.docker.listContainers({
		all: true,
		filters: { volume: [name], status: ["running", "restarting", "paused"] },
	});
	if (users.length > 0) {
		throw new AppError(
			"CONFLICT",
			`Volume ${volume} is in use by a running container. Stop the service before restoring it.`,
		);
	}
}

/** Streams the archive into the scratch volume through a created, never started helper. */
async function stageArchive(
	engine: Engine,
	scratch: string,
	tar: Readable,
	signal: AbortSignal,
): Promise<void> {
	const helper = await engine.docker.createContainer(stagingHelperOptions(scratch));
	try {
		const guarded = Readable.from(guardTar(tar, VOLUME_POLICY), { objectMode: false });
		const onAbort = () => guarded.destroy(new AppError("INTERNAL", "The restore was cancelled."));
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		try {
			await helper.putArchive(guarded, { path: STAGE_MOUNT });
		} finally {
			signal.removeEventListener("abort", onAbort);
			guarded.destroy();
		}
	} finally {
		await discard(engine, helper.id);
	}
}

/**
 * Restore: validate and stage the whole archive in a scratch volume first, then (only if the archive was read
 * completely) empty the real volume and copy the staged files in. A damaged or hostile archive therefore fails
 * before the real volume is touched; a failure during the final copy says so, because only that step can leave
 * the volume incomplete.
 */
export async function restoreVolume(
	deps: Deps,
	ref: WorkloadRef,
	volume: VolumeTarget,
	tar: Readable,
	opts: VolumeRestoreOptions,
): Promise<void> {
	const { engine } = deps;
	throwIfAborted(opts.signal);
	const target = await assertWorkloadVolume(deps, ref, volume);
	await assertQuiesced(deps, target, volume.name);
	await engine.ensureImage(HELPER_IMAGE);
	const scratch = scratchVolumeName();
	throwIfAborted(opts.signal);
	await engine.docker.createVolume({
		Name: scratch,
		Driver: "local",
		Labels: {
			[LABELS.managed]: "true",
			[LABELS.workloadId]: ref.workloadId,
			[DOCKER_LABELS.component]: COMPONENTS.restoreScratch,
		},
	});
	try {
		await stageArchive(engine, scratch, tar, opts.signal);
		// The archive was read to its end without a violation; let the caller check its integrity, then change the volume.
		await opts.verify?.();
		await assertQuiesced(deps, target, volume.name);
		await swapIn(engine, scratch, target, volume.name, opts.signal);
	} finally {
		await engine.removeVolume(scratch).catch((err: unknown) => {
			log.warn({ scratch, err: errorMessage(err) }, "could not remove a restore scratch volume");
		});
	}
}

/** The one step that changes the real volume. Whatever goes wrong in it, the caller is told the volume may be incomplete. */
async function swapIn(
	engine: Engine,
	scratch: string,
	target: string,
	volume: string,
	signal: AbortSignal,
): Promise<void> {
	throwIfAborted(signal);
	if ((archiving.get(target) ?? 0) > 0) {
		throw new AppError(
			"CONFLICT",
			`A backup of volume ${volume} is running. Restore it when the backup has finished.`,
		);
	}
	swapping.add(target);
	try {
		for (const job of swapJobs(scratch, target, signal)) {
			const result = await engine.runJob(job);
			if (result.exitCode !== 0) {
				throw new Error(`${job.cmd[0]} exited ${result.exitCode}`);
			}
		}
	} catch (err) {
		throw new AppError(
			"RUNTIME_ERROR",
			`Replacing the contents of volume ${volume} failed (${errorMessage(err)}). The volume may be incomplete: restore again.`,
		);
	} finally {
		swapping.delete(target);
	}
}
