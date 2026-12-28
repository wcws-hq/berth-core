import type { FileHandle } from "node:fs/promises";
import { link, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { getLogger } from "@wcws/logger";
import { ACCESS_LOG_MAX_BYTES, EDGE_ACCESS_LOG_FILE } from "./constants";

const log = getLogger("runtime-docker");

const READ_CHUNK_BYTES = 1024 * 1024;
/** One line longer than this is not a record the parser would accept; it is skipped without being kept in memory. */
const MAX_LINE_CHARS = 64 * 1024;
/** After the proxy created its new file, wait this long for writes already under way to the old one to land. */
const REOPEN_SETTLE_MS = 100;
/** How long the proxy gets to create the new file after the reopen signal, and how often that is checked. */
const REOPEN_WAIT_MS = 10_000;
const REOPEN_POLL_MS = 50;
/** After a rotation the proxy did not follow, the next attempt waits this long. */
const ROTATE_RETRY_MS = 30_000;

export type FollowOptions = {
	/** Host directory the proxy writes `access.log` into. */
	dir: string;
	signal: AbortSignal;
	/** Ask the proxy to close and reopen its log file (SIGUSR1). Called right after a rotation rename. */
	reopen: () => Promise<void>;
	/** Rotate when the file is larger than this. */
	maxBytes?: number;
	pollMs?: number;
	reopenWaitMs?: number;
	rotateRetryMs?: number;
};

type Open = {
	handle: FileHandle;
	ino: number;
	offset: number;
	decoder: StringDecoder;
	pending: string;
};

async function openFile(path: string, fromStart: boolean): Promise<Open | null> {
	try {
		const handle = await open(path, "r");
		const info = await handle.stat();
		return {
			handle,
			ino: info.ino,
			offset: fromStart ? 0 : info.size,
			decoder: new StringDecoder("utf8"),
			pending: "",
		};
	} catch (e) {
		if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") return null;
		throw e;
	}
}

/** Read what has been appended since `file.offset`, as complete lines. */
async function readNew(file: Open): Promise<string[]> {
	const lines: string[] = [];
	const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
	for (;;) {
		const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, file.offset);
		if (bytesRead === 0) return lines;
		file.offset += bytesRead;
		file.pending += file.decoder.write(buffer.subarray(0, bytesRead));
		let nl = file.pending.indexOf("\n");
		while (nl >= 0) {
			const line = file.pending.slice(0, nl).replace(/\r$/, "");
			if (line.length > 0 && line.length <= MAX_LINE_CHARS) lines.push(line);
			file.pending = file.pending.slice(nl + 1);
			nl = file.pending.indexOf("\n");
		}
		// A line that never ends must not grow without bound.
		if (file.pending.length > MAX_LINE_CHARS) file.pending = "";
	}
}

/**
 * Follows the proxy's access log and keeps it bounded. Only lines written after the follower started are
 * yielded. When the file passes `maxBytes` it is renamed to `access.log.1` (replacing the previous one), the proxy
 * is told to reopen its file, and the old file is read to its end before it is closed, so no line is lost to a
 * rotation. A file replaced from outside is followed from its start.
 */
export async function* followAccessLog(opts: FollowOptions): AsyncGenerator<string> {
	const path = join(opts.dir, EDGE_ACCESS_LOG_FILE);
	const previous = `${path}.1`;
	const maxBytes = opts.maxBytes ?? ACCESS_LOG_MAX_BYTES;
	const pollMs = opts.pollMs ?? 1000;
	const retryMs = opts.rotateRetryMs ?? ROTATE_RETRY_MS;
	let file: Open | null = null;
	let first = true;
	let rotateNotBefore = 0;
	try {
		while (!opts.signal.aborted) {
			if (file === null) {
				file = await openFile(path, !first);
				first = false;
			}
			if (file !== null) {
				yield* await readNew(file);
				const onDisk = await stat(path).catch(() => null);
				const size = (await file.handle.stat()).size;
				const replaced = onDisk === null || onDisk.ino !== file.ino || onDisk.size < file.offset;
				if (replaced || (size > maxBytes && Date.now() >= rotateNotBefore)) {
					if (!replaced) {
						await rm(previous, { force: true });
						await rename(path, previous);
						if (!(await proxyReopened(opts, path, file.ino))) {
							// The proxy still writes to the renamed file. Put the name back and follow the same file,
							// otherwise it would grow without bound and its lines would never be read.
							const restored = await link(previous, path).then(
								() => true,
								() => false,
							);
							if (restored) {
								await rm(previous, { force: true });
								rotateNotBefore = Date.now() + retryMs;
								continue;
							}
						}
						await sleep(REOPEN_SETTLE_MS, undefined, { signal: opts.signal }).catch(
							() => undefined,
						);
					}
					// Whatever the proxy wrote to the old file before it switched.
					yield* await readNew(file);
					await file.handle.close();
					file = null;
					continue;
				}
			}
			await sleep(pollMs, undefined, { signal: opts.signal }).catch(() => undefined);
		}
	} finally {
		await file?.handle.close().catch(() => undefined);
	}
}

/**
 * Tells the proxy to reopen its file and waits until a new file with another inode exists at `path`: the proxy
 * creates it as part of the reopen, so its appearance proves that nothing is written to the old file any more.
 */
async function proxyReopened(opts: FollowOptions, path: string, oldIno: number): Promise<boolean> {
	try {
		await opts.reopen();
	} catch (err) {
		log.warn({ err: err instanceof Error ? err.message : String(err) }, "access log reopen failed");
		return false;
	}
	const deadline = Date.now() + (opts.reopenWaitMs ?? REOPEN_WAIT_MS);
	for (;;) {
		const info = await stat(path).catch(() => null);
		if (info !== null && info.ino !== oldIno) return true;
		if (Date.now() >= deadline || opts.signal.aborted) return false;
		await sleep(REOPEN_POLL_MS, undefined, { signal: opts.signal }).catch(() => undefined);
	}
}
