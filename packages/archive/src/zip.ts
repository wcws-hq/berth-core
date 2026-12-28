import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import type { ArchiveLimits } from "@wcws/shared";
import { type CheckedEntry, type EntryChecker, type EntryKind, fail } from "./checker";
import { FsSink } from "./sink";

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;
/** The central directory of an archive within the entry cap is far below this. */
const MAX_CD_BYTES = 32 * 1024 * 1024;
const LINK_TARGET_MAX = 4096;

export type ZipEntry = {
	name: string;
	kind: EntryKind;
	mode: number;
	method: 0 | 8;
	crc: number;
	compressedSize: number;
	size: number;
	localOffset: number;
};

export type ZipIndex = { entries: ZipEntry[]; archiveSize: number; cdOffset: number };

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

function classify(
	name: string,
	madeBy: number,
	external: number,
): { kind: EntryKind; mode: number } {
	const host = madeBy >>> 8;
	const unix = host === 3 ? (external >>> 16) & 0xffff : 0;
	const type = unix & S_IFMT;
	const mode = unix & 0o7777;
	if (type === S_IFLNK) return { kind: "symlink", mode };
	if (type === S_IFDIR || name.endsWith("/") || (external & 0x10) !== 0)
		return { kind: "dir", mode };
	if (type === 0 || type === S_IFREG) return { kind: "file", mode };
	throw fail(`"${name.slice(0, 80)}" is a device, FIFO or socket, which is not allowed`);
}

/** Reads the central directory. Zip64, encryption, split archives and unusual methods are refused. */
async function readZipIndex(file: string, limits: ArchiveLimits): Promise<ZipIndex> {
	const handle = await open(file, "r");
	try {
		const { size } = await handle.stat();
		if (size < EOCD_SIZE) throw fail("it is not a zip file");
		const tailLen = Math.min(size, EOCD_SIZE + MAX_COMMENT);
		const tail = Buffer.alloc(tailLen);
		await handle.read(tail, 0, tailLen, size - tailLen);
		let eocd = -1;
		for (let i = tailLen - EOCD_SIZE; i >= 0; i--) {
			if (
				tail.readUInt32LE(i) === EOCD_SIG &&
				i + EOCD_SIZE + tail.readUInt16LE(i + 20) === tailLen
			) {
				eocd = i;
				break;
			}
		}
		if (eocd === -1) throw fail("it is not a zip file (no end-of-archive record)");
		const disk = tail.readUInt16LE(eocd + 4);
		const cdDisk = tail.readUInt16LE(eocd + 6);
		const onDisk = tail.readUInt16LE(eocd + 8);
		const total = tail.readUInt16LE(eocd + 10);
		const cdSize = tail.readUInt32LE(eocd + 12);
		const cdOffset = tail.readUInt32LE(eocd + 16);
		if (disk !== 0 || cdDisk !== 0 || onDisk !== total)
			throw fail("split zip archives are not supported");
		if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
			throw fail("zip64 archives are not supported");
		}
		if (total > limits.maxEntries) throw fail(`it holds more than ${limits.maxEntries} entries`);
		if (cdSize > MAX_CD_BYTES || cdOffset + cdSize > size)
			throw fail("the zip directory is damaged");
		const cd = Buffer.alloc(cdSize);
		await handle.read(cd, 0, cdSize, cdOffset);

		const entries: ZipEntry[] = [];
		let pos = 0;
		for (let n = 0; n < total; n++) {
			if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== CD_SIG) {
				throw fail("the zip directory is damaged");
			}
			const madeBy = cd.readUInt16LE(pos + 4);
			const flags = cd.readUInt16LE(pos + 8);
			const method = cd.readUInt16LE(pos + 10);
			const crc = cd.readUInt32LE(pos + 16);
			const compressedSize = cd.readUInt32LE(pos + 20);
			const uncompressed = cd.readUInt32LE(pos + 24);
			const nameLen = cd.readUInt16LE(pos + 28);
			const extraLen = cd.readUInt16LE(pos + 30);
			const commentLen = cd.readUInt16LE(pos + 32);
			const external = cd.readUInt32LE(pos + 38);
			const localOffset = cd.readUInt32LE(pos + 42);
			const end = pos + 46 + nameLen + extraLen + commentLen;
			if (end > cd.length) throw fail("the zip directory is damaged");
			const name = cd.toString("utf8", pos + 46, pos + 46 + nameLen);
			pos = end;
			if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0)
				throw fail("encrypted zip entries are not supported");
			if (method !== 0 && method !== 8)
				throw fail("only stored and deflated zip entries are supported");
			if (
				compressedSize === 0xffffffff ||
				uncompressed === 0xffffffff ||
				localOffset === 0xffffffff
			) {
				throw fail("zip64 archives are not supported");
			}
			const { kind, mode } = classify(name, madeBy, external);
			if (kind === "dir" && (uncompressed !== 0 || compressedSize > 2)) {
				throw fail(`the directory "${name.slice(0, 80)}" has data`);
			}
			entries.push({
				name,
				kind,
				mode,
				method,
				crc,
				compressedSize,
				size: uncompressed,
				localOffset,
			});
		}
		return { entries, archiveSize: size, cdOffset };
	} finally {
		await handle.close();
	}
}

/** Decompressed bytes of one entry; the stream fails if it yields more or fewer bytes than declared or the CRC differs. */
async function* readZipEntry(
	file: string,
	index: ZipIndex,
	entry: ZipEntry,
): AsyncGenerator<Buffer> {
	const handle = await open(file, "r");
	let dataStart: number;
	try {
		const head = Buffer.alloc(30);
		const { bytesRead } = await handle.read(head, 0, 30, entry.localOffset);
		if (bytesRead < 30 || head.readUInt32LE(0) !== LOCAL_SIG)
			throw fail("a zip entry header is damaged");
		const nameLen = head.readUInt16LE(26);
		const extraLen = head.readUInt16LE(28);
		const nameBuf = Buffer.alloc(nameLen);
		await handle.read(nameBuf, 0, nameLen, entry.localOffset + 30);
		if (nameBuf.toString("utf8") !== entry.name) {
			throw fail("a zip entry's local header does not match the directory");
		}
		dataStart = entry.localOffset + 30 + nameLen + extraLen;
	} finally {
		await handle.close();
	}
	const dataEnd = dataStart + entry.compressedSize;
	if (dataEnd > index.cdOffset) throw fail("a zip entry overlaps the directory");
	if (entry.compressedSize === 0) {
		if (entry.size !== 0) throw fail("a zip entry is empty but claims data");
		return;
	}
	const raw = createReadStream(file, { start: dataStart, end: dataEnd - 1 });
	const source = entry.method === 8 ? raw.pipe(createInflateRaw()) : raw;
	raw.once("error", (e) => source.destroy(e));
	let total = 0;
	let crc = 0;
	try {
		for await (const chunk of source) {
			const buf = chunk as Buffer;
			total += buf.length;
			if (total > entry.size) throw fail("a zip entry is larger than its directory says");
			crc = crc32(buf, crc);
			yield buf;
		}
	} catch (err) {
		if (err instanceof Error && "code" in err && String(err.code).startsWith("Z_")) {
			throw fail("a zip entry is damaged");
		}
		throw err;
	} finally {
		raw.destroy();
		source.destroy();
	}
	if (total !== entry.size) throw fail("a zip entry is shorter than its directory says");
	if (crc >>> 0 !== entry.crc) throw fail("a zip entry fails its checksum");
}

async function readSymlinkTarget(file: string, index: ZipIndex, entry: ZipEntry): Promise<string> {
	if (entry.size === 0 || entry.size > LINK_TARGET_MAX)
		throw fail("a symbolic link target is invalid");
	const chunks: Buffer[] = [];
	for await (const chunk of readZipEntry(file, index, entry)) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

function assertRatio(index: ZipIndex, limits: ArchiveLimits, declared: number): void {
	const ceiling = Math.max(limits.ratioFloorBytes, limits.maxRatio * index.archiveSize);
	if (declared > ceiling)
		throw fail("it expands far more than a normal archive does (decompression bomb)");
}

/** Walks the directory through the checker without extracting anything. */
export async function* checkedZipEntries(
	file: string,
	limits: ArchiveLimits,
	checker: EntryChecker,
): AsyncGenerator<{ entry: CheckedEntry; zip: ZipEntry; index: ZipIndex }> {
	const index = await readZipIndex(file, limits);
	let declared = 0;
	for (const zip of index.entries) declared += zip.kind === "file" ? zip.size : 0;
	assertRatio(index, limits, declared);
	for (const zip of index.entries) {
		const linkTarget = zip.kind === "symlink" ? await readSymlinkTarget(file, index, zip) : null;
		const entry = checker.check({
			name: zip.name,
			kind: zip.kind,
			size: zip.size,
			linkTarget,
			mode: zip.mode,
		});
		if (entry) yield { entry, zip, index };
	}
}

export async function extractZip(
	file: string,
	dest: string,
	limits: ArchiveLimits,
	checker: EntryChecker,
	signal?: AbortSignal,
): Promise<{ files: number; bytes: number }> {
	const sink = new FsSink(dest);
	let bytes = 0;
	for await (const { entry, zip, index } of checkedZipEntries(file, limits, checker)) {
		signal?.throwIfAborted();
		if (entry.kind === "dir") await sink.directory(entry, zip.mode || 0o755);
		else if (entry.kind === "symlink") await sink.symlink(entry);
		else if (entry.kind === "file") {
			const out = await sink.file(entry, zip.mode || 0o644);
			await pipeline(Readable.from(readZipEntry(file, index, zip)), out, signal ? { signal } : {});
			bytes += entry.size;
		}
	}
	return { files: sink.files, bytes };
}
