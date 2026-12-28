import { once } from "node:events";
import { createReadStream, type WriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createGunzip } from "node:zlib";
import type { ArchiveLimits } from "@wcws/shared";
import { type CheckedEntry, type CheckerPolicy, EntryChecker, fail } from "./checker";
import { FsSink } from "./sink";
import { TarParser } from "./tar";

/**
 * Passes a tar stream through unchanged while checking every entry against `policy`. A chunk is only
 * yielded once everything in it has been validated, so a consumer never receives bytes of a rejected
 * archive beyond the chunk the violation sits in, and a truncated archive fails at the end.
 */
export async function* guardTar(
	source: AsyncIterable<Buffer>,
	policy: CheckerPolicy,
): AsyncGenerator<Buffer> {
	const parser = new TarParser();
	const checker = new EntryChecker(policy);
	for await (const chunk of source) {
		for (const event of parser.push(chunk)) {
			if (event.type === "entry") checker.check(event.header);
		}
		yield chunk;
	}
	parser.finish();
}

/** The decompressed bytes of a gzip file, refusing output that is larger than a legitimate archive could be. */
export async function* gunzipLimited(file: string, limits: ArchiveLimits): AsyncGenerator<Buffer> {
	const { size } = await stat(file);
	const ceiling = Math.min(
		limits.maxExpandedBytes + limits.maxEntries * 1024 + 4 * 1024 * 1024,
		Math.max(limits.ratioFloorBytes, limits.maxRatio * size),
	);
	const input = createReadStream(file);
	const gunzip = createGunzip();
	input.once("error", (e) => gunzip.destroy(e));
	input.pipe(gunzip);
	let out = 0;
	try {
		for await (const chunk of gunzip) {
			const buf = chunk as Buffer;
			out += buf.length;
			if (out > ceiling)
				throw fail("it expands far more than a normal archive does (decompression bomb)");
			yield buf;
		}
	} catch (err) {
		if (err instanceof Error && "code" in err && String(err.code).startsWith("Z_")) {
			throw fail("it is not a valid gzip file");
		}
		throw err;
	} finally {
		input.destroy();
		gunzip.destroy();
	}
}

async function write(stream: WriteStream, chunk: Buffer): Promise<void> {
	if (!stream.write(chunk)) await once(stream, "drain");
}

async function close(stream: WriteStream): Promise<void> {
	const finished = once(stream, "close");
	stream.end();
	await finished;
}

type TarVisit = (entry: CheckedEntry, mode: number) => Promise<WriteStream | null>;

/**
 * Walks a tar stream through the checker. `open` is called for every entry; for a regular file it may
 * return a stream that receives the body (null skips the body).
 */
async function walkTar(
	source: AsyncIterable<Buffer>,
	checker: EntryChecker,
	open: TarVisit,
): Promise<void> {
	const parser = new TarParser();
	let current: WriteStream | null = null;
	try {
		for await (const chunk of source) {
			for (const event of parser.push(chunk)) {
				if (event.type === "entry") {
					const entry = checker.check(event.header);
					current = entry ? await open(entry, event.header.mode) : null;
				} else if (event.type === "data") {
					if (current) await write(current, event.chunk);
				} else if (current) {
					await close(current);
					current = null;
				}
			}
		}
		parser.finish();
	} finally {
		(current as WriteStream | null)?.destroy();
	}
}

/** Lists a tar stream through the checker without writing anything. */
export async function listTar(
	source: AsyncIterable<Buffer>,
	checker: EntryChecker,
	onEntry: (entry: CheckedEntry) => void,
): Promise<void> {
	await walkTar(source, checker, async (entry) => {
		onEntry(entry);
		return null;
	});
}

export async function extractTar(
	source: AsyncIterable<Buffer>,
	dest: string,
	checker: EntryChecker,
	signal?: AbortSignal,
): Promise<{ files: number; bytes: number }> {
	const sink = new FsSink(dest);
	let bytes = 0;
	await walkTar(source, checker, async (entry, mode) => {
		signal?.throwIfAborted();
		switch (entry.kind) {
			case "dir":
				await sink.directory(entry, mode || 0o755);
				return null;
			case "symlink":
				await sink.symlink(entry);
				return null;
			case "hardlink":
				await sink.hardlink(entry);
				return null;
			case "file":
				bytes += entry.size;
				return sink.file(entry, mode || 0o644);
		}
	});
	return { files: sink.files, bytes };
}
