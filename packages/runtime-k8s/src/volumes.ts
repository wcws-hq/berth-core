import { Readable } from "node:stream";
import { guardTar, VOLUME_POLICY } from "@wcws/archive";
import type { VolumeRestoreOptions, VolumeTarget } from "@wcws/runtime";
import { AppError, type WorkloadRef } from "@wcws/shared";
import type { Ctx } from "./context";
import { openExecStream } from "./exec";

const STDERR_TAIL = 500;

/** `tar` reads or writes the volume through the workload's own mount; nothing else is run, no shell, no quoting. */
export function tarCreateArgv(mountPath: string): string[] {
	return ["tar", "-cf", "-", "-C", mountPath, "."];
}

export function tarExtractArgv(mountPath: string): string[] {
	return ["tar", "-xf", "-", "-C", mountPath];
}

const MISSING_TAR_RE =
	/executable file not found|not found in \$PATH|exec: "tar"|no such file or directory/i;

/** A clear message for the two ways a Kubernetes volume archive fails: no `tar` in the image, or tar itself failing. */
export function explainTarFailure(
	volume: string,
	failure: { exitCode?: number; stderr?: string; cause?: unknown },
): AppError {
	const detail =
		`${failure.stderr ?? ""} ${failure.cause instanceof Error ? failure.cause.message : ""}`.trim();
	if (failure.exitCode === 126 || failure.exitCode === 127 || MISSING_TAR_RE.test(detail)) {
		return new AppError(
			"RUNTIME_ERROR",
			`Volume ${volume} cannot be archived: the container image has no tar. Volume backups and restores on Kubernetes run tar inside a running pod of the workload, so the image has to provide it.`,
		);
	}
	const tail = detail.slice(-STDERR_TAIL);
	return new AppError(
		"RUNTIME_ERROR",
		`tar${failure.exitCode === undefined ? "" : ` exited with code ${failure.exitCode}`} while reading or writing volume ${volume}${tail ? `: ${tail}` : ""}`,
	);
}

/** The volume as a tar stream, produced by `tar` in a running pod. The stream fails unless tar finished cleanly. */
export async function archiveVolume(
	ctx: Ctx,
	ref: WorkloadRef,
	volume: VolumeTarget,
	opts: { signal: AbortSignal },
): Promise<Readable> {
	opts.signal.throwIfAborted();
	const exec = await openExecStream(ctx, ref, tarCreateArgv(volume.mountPath)).catch(
		(cause: unknown) => {
			throw cause instanceof AppError ? cause : explainTarFailure(volume.name, { cause });
		},
	);
	const onAbort = () =>
		exec.stdout.destroy(new AppError("INTERNAL", "The volume backup was cancelled."));
	opts.signal.addEventListener("abort", onAbort, { once: true });
	async function* output(): AsyncGenerator<Buffer> {
		try {
			for await (const chunk of exec.stdout) yield chunk as Buffer;
			const result = await exec.wait().catch((cause: unknown) => {
				throw explainTarFailure(volume.name, { cause });
			});
			if (result.exitCode !== 0) throw explainTarFailure(volume.name, result);
		} finally {
			opts.signal.removeEventListener("abort", onAbort);
		}
	}
	return Readable.from(output(), { objectMode: false });
}

/**
 * Extracts a validated tar over the volume inside a running pod. Unlike Docker there is no scratch volume
 * and nothing is removed first: files in the archive overwrite files of the same name, files that are not in
 * the archive stay. The workload has to be running (that is where `tar` lives), so the application should be
 * restarted afterwards.
 */
export async function restoreVolume(
	ctx: Ctx,
	ref: WorkloadRef,
	volume: VolumeTarget,
	tar: Readable,
	opts: VolumeRestoreOptions,
): Promise<void> {
	opts.signal.throwIfAborted();
	const guarded = Readable.from(guardTar(tar, VOLUME_POLICY), { objectMode: false });
	const state: { integrity?: Error } = {};
	guarded.once("error", (e: Error) => {
		state.integrity = e;
	});
	const onAbort = () => guarded.destroy(new AppError("INTERNAL", "The restore was cancelled."));
	opts.signal.addEventListener("abort", onAbort, { once: true });
	try {
		const exec = await openExecStream(ctx, ref, tarExtractArgv(volume.mountPath), {
			stdin: guarded,
		});
		exec.stdout.resume();
		let result: { exitCode: number; stderr: string };
		try {
			result = await exec.wait();
		} catch (cause) {
			throw state.integrity ?? explainTarFailure(volume.name, { cause });
		}
		if (state.integrity) throw state.integrity;
		if (result.exitCode !== 0) throw explainTarFailure(volume.name, result);
		await opts.verify?.();
	} finally {
		opts.signal.removeEventListener("abort", onAbort);
		guarded.destroy();
	}
}
