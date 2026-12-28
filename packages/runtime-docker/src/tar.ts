import { AppError } from "@wcws/shared";

/**
 * Minimal ustar writer for `putArchive`. Only regular files and directories, names of at most 100
 * bytes (no prefix field, so there is no ambiguity about where a path splits), no links, no devices.
 */

type EntryMeta = { name: string; mode: number; uid: number; gid: number };

export type TarEntry =
	| ({ type: "file"; content: Buffer } & EntryMeta)
	| ({ type: "dir" } & EntryMeta);

const BLOCK = 512;
const NAME_MAX = 100;
const OCTAL_MAX_7 = 0o7777777; // 7 octal digits, used for uid, gid and mode
const OCTAL_MAX_11 = 0o77777777777; // 11 octal digits, used for size

function octal(value: number, width: number): string {
	return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function checkName(name: string, type: TarEntry["type"]): string {
	const stored = type === "dir" && !name.endsWith("/") ? `${name}/` : name;
	if (Buffer.byteLength(stored, "utf8") > NAME_MAX) {
		throw new AppError("BAD_REQUEST", `Archive entry name is longer than ${NAME_MAX} bytes.`);
	}
	if (name.length === 0 || name.includes("\0") || name.startsWith("/")) {
		throw new AppError("BAD_REQUEST", "Archive entry name must be a non-empty relative path.");
	}
	if (name.split("/").includes("..")) {
		throw new AppError("BAD_REQUEST", "Archive entry name must not contain '..'.");
	}
	return stored;
}

function checkNumber(label: string, value: number, max: number): void {
	if (!Number.isInteger(value) || value < 0 || value > max) {
		throw new AppError("BAD_REQUEST", `Archive entry ${label} is out of range.`);
	}
}

function header(entry: EntryMeta, type: TarEntry["type"], size: number): Buffer {
	const name = checkName(entry.name, type);
	checkNumber("mode", entry.mode, 0o7777);
	checkNumber("uid", entry.uid, OCTAL_MAX_7);
	checkNumber("gid", entry.gid, OCTAL_MAX_7);
	checkNumber("size", size, OCTAL_MAX_11);
	const block = Buffer.alloc(BLOCK);
	block.write(name, 0, "utf8");
	block.write(octal(entry.mode, 8), 100, "ascii");
	block.write(octal(entry.uid, 8), 108, "ascii");
	block.write(octal(entry.gid, 8), 116, "ascii");
	block.write(octal(size, 12), 124, "ascii");
	block.write(octal(0, 12), 136, "ascii"); // mtime: fixed so identical input gives identical archives
	block.fill(0x20, 148, 156); // checksum field counts as spaces while summing
	block.write(type === "dir" ? "5" : "0", 156, "ascii");
	block.write("ustar\0", 257, "ascii");
	block.write("00", 263, "ascii");
	let sum = 0;
	for (const byte of block) sum += byte;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
	return block;
}

/** Builds the archive. Entries are written in the given order; directories must come before their files. */
export function buildTar(entries: readonly TarEntry[]): Buffer {
	const parts: Buffer[] = [];
	for (const entry of entries) {
		parts.push(header(entry, entry.type, entry.type === "file" ? entry.content.length : 0));
		if (entry.type === "file" && entry.content.length > 0) {
			parts.push(entry.content);
			const pad = (BLOCK - (entry.content.length % BLOCK)) % BLOCK;
			if (pad > 0) parts.push(Buffer.alloc(pad));
		}
	}
	parts.push(Buffer.alloc(BLOCK * 2));
	return Buffer.concat(parts);
}

/**
 * A one-file archive whose content is streamed, for files too large to hold in memory. `source` must yield exactly
 * `size` bytes: a stream that ends early, runs long or fails makes the archive fail too, so the file never looks
 * complete when it is not.
 */
export async function* tarOfStream(
	entry: EntryMeta & { size: number },
	source: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
	yield header(entry, "file", entry.size);
	let seen = 0;
	for await (const chunk of source) {
		seen += chunk.length;
		if (seen > entry.size) {
			throw new AppError("BAD_REQUEST", `${entry.name} is longer than announced.`);
		}
		yield chunk;
	}
	if (seen !== entry.size) throw new AppError("BAD_REQUEST", `${entry.name} ended early.`);
	const pad = (BLOCK - (entry.size % BLOCK)) % BLOCK;
	yield Buffer.alloc(pad + BLOCK * 2);
}
