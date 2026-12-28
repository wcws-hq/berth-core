import type { EntryKind } from "./checker";
import { fail } from "./checker";

const BLOCK = 512;
/** Largest pax or GNU long-name payload accepted. */
const META_MAX_BYTES = 1024 * 1024;
const LONG_NAME_MAX_BYTES = 8192;

type TarHeader = {
	name: string;
	kind: EntryKind;
	size: number;
	mode: number;
	uid: number;
	gid: number;
	linkTarget: string | null;
};

export type TarEvent =
	| { type: "entry"; header: TarHeader }
	| { type: "data"; chunk: Buffer }
	| { type: "end" };

type Pending = { path?: string; linkpath?: string; size?: number };

type State =
	| { phase: "header" }
	| { phase: "body"; left: number; pad: number; emit: boolean }
	| { phase: "meta"; type: "x" | "g" | "L" | "K"; left: number; pad: number; chunks: Buffer[] }
	| { phase: "skip"; left: number }
	| { phase: "done" };

function isZero(block: Buffer): boolean {
	for (const byte of block) if (byte !== 0) return false;
	return true;
}

function cString(buf: Buffer): string {
	const end = buf.indexOf(0);
	return buf.toString("utf8", 0, end === -1 ? buf.length : end);
}

function octal(buf: Buffer, what: string): number {
	if ((buf[0] ?? 0) & 0x80)
		throw fail(`the tar header stores ${what} in an unsupported binary form`);
	const text = cString(buf).trim();
	if (text === "") return 0;
	if (!/^[0-7]+$/.test(text)) throw fail(`the tar header has an invalid ${what}`);
	const value = Number.parseInt(text, 8);
	if (!Number.isSafeInteger(value)) throw fail(`the tar header has an invalid ${what}`);
	return value;
}

function checksumOk(block: Buffer): boolean {
	const stored = octal(block.subarray(148, 156), "checksum");
	let unsigned = 0;
	let signed = 0;
	for (let i = 0; i < BLOCK; i++) {
		const byte = i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
		unsigned += byte;
		signed += byte > 127 ? byte - 256 : byte;
	}
	return stored === unsigned || stored === signed;
}

/** `len key=value\n` records of a pax extended header. Only the keys that change meaning are kept. */
function parsePax(payload: Buffer): Pending {
	const out: Pending = {};
	let pos = 0;
	while (pos < payload.length) {
		const space = payload.indexOf(0x20, pos);
		if (space === -1) throw fail("a pax header record is malformed");
		const len = Number.parseInt(payload.toString("ascii", pos, space), 10);
		if (!Number.isSafeInteger(len) || len < space - pos + 3 || pos + len > payload.length) {
			throw fail("a pax header record is malformed");
		}
		const record = payload.toString("utf8", space + 1, pos + len - 1);
		pos += len;
		const eq = record.indexOf("=");
		if (eq === -1) throw fail("a pax header record is malformed");
		const key = record.slice(0, eq);
		const value = record.slice(eq + 1);
		if (key === "path") out.path = value;
		else if (key === "linkpath") out.linkpath = value;
		else if (key === "size") {
			if (!/^[0-9]{1,15}$/.test(value)) throw fail("a pax size is invalid");
			out.size = Number(value);
		} else if (key.startsWith("GNU.sparse")) throw fail("sparse files are not supported");
	}
	return out;
}

/**
 * Strict streaming tar reader. It understands ustar, pax and GNU long names, and refuses everything
 * else: devices, FIFOs, sparse files, binary-encoded sizes, bad checksums, data after the end marker.
 * Feed it chunks with `push`; it returns the events they produced. Bodies are returned as views into
 * the chunk, never copied.
 */
export class TarParser {
	private state: State = { phase: "header" };
	private buffer: Buffer = Buffer.alloc(0);
	private zeroBlocks = 0;
	private pending: Pending = {};
	private longName: string | undefined;
	private longLink: string | undefined;
	private started = false;

	push(chunk: Buffer): TarEvent[] {
		const events: TarEvent[] = [];
		let input = chunk;
		for (;;) {
			const state = this.state;
			if (state.phase === "done") {
				// Only zero padding may follow the end marker.
				if (!isZero(input)) throw fail("there is data after the end of the tar archive");
				return events;
			}
			if (state.phase === "body" || state.phase === "meta" || state.phase === "skip") {
				if (input.length === 0) return events;
				const take = Math.min(state.left, input.length);
				const piece = input.subarray(0, take);
				input = input.subarray(take);
				state.left -= take;
				if (state.phase === "body" && state.emit && take > 0) {
					events.push({ type: "data", chunk: piece });
				} else if (state.phase === "meta") state.chunks.push(Buffer.from(piece));
				if (state.left > 0) return events;
				if (state.phase === "body") {
					events.push({ type: "end" });
					this.afterPayload(state.pad);
				} else if (state.phase === "meta") {
					this.finishMeta(state);
				} else this.state = { phase: "header" };
				continue;
			}
			// Header phase: collect a whole 512-byte block.
			if (this.buffer.length + input.length < BLOCK) {
				this.buffer = Buffer.concat([this.buffer, input]);
				return events;
			}
			const need = BLOCK - this.buffer.length;
			const block =
				this.buffer.length === 0
					? input.subarray(0, BLOCK)
					: Buffer.concat([this.buffer, input.subarray(0, need)]);
			input = input.subarray(need);
			this.buffer = Buffer.alloc(0);
			this.onHeader(block, events);
		}
	}

	/** Call after the last chunk: the archive must have ended cleanly. */
	finish(): void {
		if (this.state.phase === "done") return;
		if (this.state.phase === "header" && this.buffer.length === 0 && this.zeroBlocks >= 1) return;
		if (this.state.phase === "header" && this.buffer.length === 0 && !this.started) return;
		throw fail("the tar archive is truncated");
	}

	private afterPayload(pad: number): void {
		// Padding after a payload is skipped by switching to a skip state when there is any.
		this.state = pad > 0 ? { phase: "skip", left: pad } : { phase: "header" };
	}

	private finishMeta(state: Extract<State, { phase: "meta" }>): void {
		const payload = Buffer.concat(state.chunks);
		if (state.type === "x") this.pending = { ...this.pending, ...parsePax(payload) };
		else if (state.type === "L") this.longName = cString(payload);
		else if (state.type === "K") this.longLink = cString(payload);
		// "g" (global pax, written by `git archive`) carries nothing we act on.
		this.afterPayload(state.pad);
	}

	private onHeader(block: Buffer, events: TarEvent[]): void {
		if (isZero(block)) {
			this.zeroBlocks++;
			if (this.zeroBlocks >= 2) this.state = { phase: "done" };
			return;
		}
		if (this.zeroBlocks > 0) throw fail("the tar archive has a stray zero block");
		this.started = true;
		if (!checksumOk(block))
			throw fail("a tar header has a bad checksum, so it is damaged or not a tar archive");
		const typeflag = String.fromCharCode(block[156] ?? 0);
		const size = octal(block.subarray(124, 136), "size");
		const pad = (BLOCK - (size % BLOCK)) % BLOCK;

		if (typeflag === "x" || typeflag === "g" || typeflag === "L" || typeflag === "K") {
			const cap = typeflag === "L" || typeflag === "K" ? LONG_NAME_MAX_BYTES : META_MAX_BYTES;
			if (size > cap) throw fail("a tar metadata header is too large");
			if (size === 0) {
				this.afterPayload(0);
				return;
			}
			this.state = { phase: "meta", type: typeflag, left: size, pad, chunks: [] };
			return;
		}

		// Only POSIX ustar uses the prefix field; GNU headers reuse those bytes for timestamps.
		const posix = block.toString("latin1", 257, 265) === "ustar\u000000";
		const prefix = posix ? cString(block.subarray(345, 500)) : "";
		const baseName = cString(block.subarray(0, 100));
		const stored = prefix ? `${prefix}/${baseName}` : baseName;
		const name = this.pending.path ?? this.longName ?? stored;
		const linkStored = cString(block.subarray(157, 257));
		const linkTarget = this.pending.linkpath ?? this.longLink ?? linkStored;
		const realSize = this.pending.size ?? size;
		this.pending = {};
		this.longName = undefined;
		this.longLink = undefined;

		let kind: EntryKind;
		switch (typeflag) {
			case "0":
			case "\0":
			case "7":
				kind = "file";
				break;
			case "5":
				kind = "dir";
				break;
			case "2":
				kind = "symlink";
				break;
			case "1":
				kind = "hardlink";
				break;
			case "3":
			case "4":
			case "6":
				throw fail(`"${name.slice(0, 80)}" is a device or FIFO, which is not allowed`);
			default:
				throw fail(`"${name.slice(0, 80)}" has an unsupported tar entry type`);
		}
		if (kind !== "file" && realSize !== 0)
			throw fail(`"${name.slice(0, 80)}" is a link or directory with data`);
		const header: TarHeader = {
			name: kind === "dir" && !name.endsWith("/") ? `${name}/` : name,
			kind,
			size: kind === "file" ? realSize : 0,
			mode: octal(block.subarray(100, 108), "mode"),
			uid: octal(block.subarray(108, 116), "uid"),
			gid: octal(block.subarray(116, 124), "gid"),
			linkTarget: kind === "symlink" || kind === "hardlink" ? linkTarget : null,
		};
		events.push({ type: "entry", header });
		if (kind === "file" && realSize > 0) {
			this.state = {
				phase: "body",
				left: realSize,
				pad: (BLOCK - (realSize % BLOCK)) % BLOCK,
				emit: true,
			};
		} else {
			events.push({ type: "end" });
			this.state = { phase: "header" };
		}
	}
}
