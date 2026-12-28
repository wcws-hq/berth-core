import { pipeline, type Readable } from "node:stream";
import { getLogger } from "@wcws/logger";
import { AppError, type Op, type WorkloadRef } from "@wcws/shared";
import { decryptStream, encryptStream } from "./age";
import {
	type BackupDeps,
	type BackupResult,
	damagedObject,
	Meter,
	RUN_ID_RE,
	stamp,
} from "./index";
import { assertSafeRelativePath, createStore } from "./storage";

const log = getLogger("agent.backup.volume");

export type VolumeBackupOp = Extract<Op, { kind: "volume.backup" }>;
export type VolumeRestoreOp = Extract<Op, { kind: "volume.restore" }>;

/**
 * `org/project/env/name/volumes/<volume>/<stamp>-<runId>.tar.age`: under the service's own prefix like a
 * database backup, in a folder of its own so the volume is evident from the key.
 */
export function volumeObjectKeyFor(
	ref: WorkloadRef,
	volume: string,
	backupRunId: string,
	now: number,
): string {
	return [
		ref.orgSlug,
		ref.projectSlug,
		ref.environmentSlug,
		ref.name,
		"volumes",
		volume,
		`${stamp(now)}-${backupRunId}.tar.age`,
	].join("/");
}

/**
 * Archive one volume and store it encrypted to the organization's age recipient. The tar stream comes from the
 * runtime and goes through the encrypter, a meter and the store without ever being held in memory or written to
 * the node's disk; if the archive could not be produced completely the stream errors and no object is kept.
 */
export async function runVolumeBackup(op: VolumeBackupOp, deps: BackupDeps): Promise<BackupResult> {
	if (!RUN_ID_RE.test(op.backupRunId)) {
		throw new AppError("BAD_REQUEST", "The backup run id is not valid.");
	}
	const objectKey = volumeObjectKeyFor(op.ref, op.volume, op.backupRunId, deps.clock.now());
	assertSafeRelativePath(objectKey, "object key");
	const store = createStore(op.destination, deps.dataDir, deps.network);
	let tar: Readable | undefined;
	try {
		tar = await deps.runtime.volumeArchive(
			op.ref,
			{ name: op.volume, mountPath: op.mountPath },
			{ signal: deps.signal },
		);
		const cipher = await encryptStream(tar, op.ageRecipient);
		const meter = new Meter();
		pipeline(cipher, meter, () => undefined);
		await store.put(objectKey, meter, deps.signal);
		log.info({ backupRunId: op.backupRunId, sizeBytes: meter.bytes }, "volume backup stored");
		return { objectKey, sizeBytes: meter.bytes, sha256: meter.digest() };
	} finally {
		tar?.destroy();
		await store.close();
	}
}

/**
 * Restore a volume from a stored backup. The object is hashed and counted as it streams in; the runtime calls
 * the verify hook once the whole archive was read (Docker: before the volume changes), and a digest or size that
 * differs from what the backup recorded fails the restore. Age's authentication already rejects a tampered or
 * truncated object; the digest additionally rejects a different, valid object under the same key.
 */
export async function runVolumeRestore(op: VolumeRestoreOp, deps: BackupDeps): Promise<void> {
	assertSafeRelativePath(op.objectKey, "object key");
	const store = createStore(op.source, deps.dataDir, deps.network);
	let plain: Readable | undefined;
	try {
		const stored = await store.open(op.objectKey, deps.signal);
		const meter = new Meter();
		stored.once("error", (e) => meter.destroy(e));
		stored.pipe(meter);
		plain = await decryptStream(meter, op.ageIdentity);
		const state: { integrity?: Error } = {};
		plain.once("error", (e: Error) => {
			state.integrity = e;
		});
		try {
			await deps.runtime.volumeRestore(
				op.ref,
				{ name: op.volume, mountPath: op.mountPath },
				plain,
				{
					signal: deps.signal,
					verify: () => {
						if (meter.bytes !== op.sizeBytes || meter.digest() !== op.sha256) {
							throw new AppError(
								"BAD_REQUEST",
								"The backup object does not match the size and digest recorded when it was made, so it was not restored.",
							);
						}
					},
				},
			);
		} catch (e) {
			throw state.integrity && !(e instanceof AppError) ? damagedObject(state.integrity) : e;
		}
		if (state.integrity) throw damagedObject(state.integrity);
		log.info({ backupRunId: op.backupRunId }, "volume restored");
	} finally {
		plain?.destroy();
		await store.close();
	}
}
