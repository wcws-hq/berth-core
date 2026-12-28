import { createHash, randomBytes } from "node:crypto";
import { pipeline, Readable, Transform } from "node:stream";
import { getLogger, scrubString } from "@wcws/logger";
import type { ExecStream, Runtime } from "@wcws/runtime";
import { AppError, type Op, type WorkloadRef } from "@wcws/shared";
import { type Clock, errorMessage, truncate } from "../util";
import { decryptStream, encryptStream } from "./age";
import { dumpPlan, restorePlan } from "./engines";
import { assertSafeRelativePath, createStore, type EndpointNetwork } from "./storage";

const log = getLogger("agent.backup");

export type BackupRunOp = Extract<Op, { kind: "backup.run" }>;
export type BackupRestoreOp = Extract<Op, { kind: "backup.restore" }>;
export type BackupDeleteOp = Extract<Op, { kind: "backup.delete" }>;
export type BackupProbeOp = Extract<Op, { kind: "backup.probe" }>;
export type BackupResult = { objectKey: string; sizeBytes: number; sha256: string };

export type BackupDeps = {
	runtime: Runtime;
	dataDir: string;
	/** Name resolution for custom object-store endpoints; the node's own resolver unless a test replaces it. */
	network?: EndpointNetwork | undefined;
	clock: Clock;
	signal: AbortSignal;
};

/** What the object-store ops need: no workload, so no runtime. */
export type StoreDeps = Pick<BackupDeps, "dataDir" | "signal" | "network">;

export const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Counts bytes and hashes them as they pass, so the digest covers exactly what gets stored.
 * The counter must not be called `size`: the S3 uploader reads `Body.size` to plan parts.
 */
export class Meter extends Transform {
	bytes = 0;
	private readonly hash = createHash("sha256");

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (err?: Error | null, data?: Buffer) => void,
	): void {
		this.bytes += chunk.length;
		this.hash.update(chunk);
		done(null, chunk);
	}

	digest(): string {
		return this.hash.digest("hex");
	}
}

export function stamp(ms: number): string {
	return new Date(ms)
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d+Z$/, "Z");
}

export function objectKeyFor(
	ref: WorkloadRef,
	backupRunId: string,
	extension: string,
	now: number,
): string {
	return [
		ref.orgSlug,
		ref.projectSlug,
		ref.environmentSlug,
		ref.name,
		`${stamp(now)}-${backupRunId}.${extension}.age`,
	].join("/");
}

function commandFailure(tool: string, exitCode: number, stderr: string): AppError {
	const detail = truncate(scrubString(stderr.trim()), 1000);
	return new AppError(
		"RUNTIME_ERROR",
		`${tool} exited with code ${exitCode}${detail ? `: ${detail}` : ""}`,
	);
}

export function damagedObject(cause: Error): AppError {
	return new AppError(
		"BAD_REQUEST",
		`The backup object is damaged or truncated, the restore did not complete: ${errorMessage(cause)}`,
	);
}

/**
 * Yield the dump's stdout and, once it ends, check the exit code before letting the stream
 * finish. A failed dump therefore errors the whole pipeline instead of storing a truncated
 * backup that looks complete.
 */
async function* verifiedOutput(
	exec: ExecStream,
	tool: string,
	onFailure: (e: AppError) => void,
): AsyncGenerator<Buffer> {
	for await (const chunk of exec.stdout) yield chunk as Buffer;
	const { exitCode, stderr } = await exec.wait();
	if (exitCode !== 0) {
		const failure = commandFailure(tool, exitCode, stderr);
		onFailure(failure);
		throw failure;
	}
}

export async function runBackup(op: BackupRunOp, deps: BackupDeps): Promise<BackupResult> {
	const plan = dumpPlan(op.db);
	if (!RUN_ID_RE.test(op.backupRunId))
		throw new AppError("BAD_REQUEST", "The backup run id is not valid.");
	const tool = plan.argv[0] ?? "dump";
	const objectKey = objectKeyFor(op.ref, op.backupRunId, plan.extension, deps.clock.now());
	assertSafeRelativePath(objectKey, "object key");
	const store = createStore(op.destination, deps.dataDir, deps.network);
	try {
		const exec = await deps.runtime.execStream(op.ref, plan.argv, {
			env: plan.env,
			...(plan.stdin ? { stdin: plan.stdin } : {}),
		});
		const failure: { dump?: AppError } = {};
		const plain = Readable.from(
			verifiedOutput(exec, tool, (e) => {
				failure.dump = e;
			}),
			{ objectMode: false },
		);
		const onAbort = () => plain.destroy(new AppError("INTERNAL", "Backup cancelled."));
		deps.signal.addEventListener("abort", onAbort, { once: true });
		try {
			const cipher = await encryptStream(plain, op.ageRecipient);
			const meter = new Meter();
			pipeline(cipher, meter, () => undefined);
			try {
				await store.put(objectKey, meter, deps.signal);
			} catch (e) {
				throw failure.dump ?? e;
			}
			log.info({ backupRunId: op.backupRunId, sizeBytes: meter.bytes }, "backup stored");
			return { objectKey, sizeBytes: meter.bytes, sha256: meter.digest() };
		} finally {
			deps.signal.removeEventListener("abort", onAbort);
			plain.destroy();
		}
	} finally {
		await store.close();
	}
}

export async function runRestore(op: BackupRestoreOp, deps: BackupDeps): Promise<void> {
	const plan = restorePlan(op.db);
	assertSafeRelativePath(op.objectKey, "object key");
	const tool = plan.argv[0] ?? "restore";
	const store = createStore(op.source, deps.dataDir, deps.network);
	let plain: Readable | undefined;
	let exec: ExecStream | undefined;
	const onAbort = () => {
		plain?.destroy(new AppError("INTERNAL", "Restore cancelled."));
		exec?.stdout.destroy();
	};
	deps.signal.addEventListener("abort", onAbort, { once: true });
	try {
		const cipher = await store.open(op.objectKey, deps.signal);
		plain = await decryptStream(cipher, op.ageIdentity);
		const state: { integrity?: Error } = {};
		plain.once("error", (e: Error) => {
			state.integrity = e;
		});
		exec = await deps.runtime.execStream(op.ref, plan.argv, { env: plan.env, stdin: plain });
		// The tools print nothing useful on stdout; draining it keeps the exec session from stalling.
		exec.stdout.resume();
		let outcome: { exitCode: number; stderr: string };
		try {
			outcome = await exec.wait();
		} catch (e) {
			throw state.integrity ? damagedObject(state.integrity) : e;
		}
		// Checked even when the tool exited 0: a truncated stream can end on a clean boundary.
		if (state.integrity) throw damagedObject(state.integrity);
		if (outcome.exitCode !== 0) throw commandFailure(tool, outcome.exitCode, outcome.stderr);
		log.info({ backupRunId: op.backupRunId }, "backup restored");
	} finally {
		deps.signal.removeEventListener("abort", onAbort);
		plain?.destroy();
		await store.close();
	}
}

/**
 * Only `*.age` objects can be deleted: a command can name any key, but it can never make the agent
 * remove a file this code did not write as a backup.
 */
export async function deleteBackup(
	op: BackupDeleteOp,
	deps: StoreDeps,
): Promise<{ removed: boolean }> {
	assertSafeRelativePath(op.objectKey, "object key");
	if (!op.objectKey.endsWith(".age")) {
		throw new AppError("BAD_REQUEST", "Only encrypted backup objects can be deleted.");
	}
	const store = createStore(op.destination, deps.dataDir, deps.network);
	try {
		const removed = await store.remove(op.objectKey, deps.signal);
		log.info({ removed }, "backup object deleted");
		return { removed };
	} finally {
		await store.close();
	}
}

const PROBE_BYTES = 32;

async function readSmall(stream: Readable, max: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream) {
		size += (chunk as Buffer).length;
		if (size > max) {
			stream.destroy();
			throw new AppError("RUNTIME_ERROR", "The destination returned more data than was written.");
		}
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

/**
 * Write a tiny random object, read it back and delete it, so a destination is proven usable from
 * this node (credentials, reachability, permissions) before a real backup depends on it.
 */
export async function probeDestination(
	op: BackupProbeOp,
	deps: StoreDeps,
): Promise<{ latencyMs: number }> {
	const store = createStore(op.destination, deps.dataDir, deps.network);
	const key = `.wcws-probe-${randomBytes(8).toString("hex")}`;
	const payload = randomBytes(PROBE_BYTES);
	const started = performance.now();
	let failure: unknown;
	try {
		try {
			await store.put(key, Readable.from([payload]), deps.signal);
			const read = await readSmall(await store.open(key, deps.signal), PROBE_BYTES);
			if (!read.equals(payload)) {
				throw new AppError(
					"RUNTIME_ERROR",
					"The destination returned different data than was written.",
				);
			}
		} catch (e) {
			failure = e;
		}
		try {
			await store.remove(key, deps.signal);
		} catch (e) {
			failure ??= e;
		}
		if (failure) throw failure;
		return { latencyMs: Math.round(performance.now() - started) };
	} finally {
		await store.close();
	}
}
