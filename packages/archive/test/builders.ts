import { crc32, deflateRawSync, gzipSync } from "node:zlib";

/** Hand-rolled archive writers so tests can produce the hostile shapes real tools refuse to write. */

export type TarSpec = {
	name: string;
	type?:
		| "file"
		| "dir"
		| "symlink"
		| "hardlink"
		| "char"
		| "block"
		| "fifo"
		| "pax"
		| "gnu-long"
		| "raw";
	content?: Buffer | string;
	linkname?: string;
	mode?: number;
	uid?: number;
	gid?: number;
	/** Written into the size field instead of the real length (for lying headers). */
	sizeField?: number;
	/** Overrides the type flag byte. */
	flag?: string;
	skipChecksum?: boolean;
	/** Use the POSIX `ustar` prefix field with this directory. */
	prefix?: string;
};

const TYPE_FLAG: Record<NonNullable<TarSpec["type"]>, string> = {
	file: "0",
	dir: "5",
	symlink: "2",
	hardlink: "1",
	char: "3",
	block: "4",
	fifo: "6",
	pax: "x",
	"gnu-long": "L",
	raw: "0",
};

function octal(value: number, width: number): string {
	return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

export function tarHeader(spec: TarSpec, size: number): Buffer {
	const block = Buffer.alloc(512);
	block.write(spec.name.slice(0, 100), 0, "utf8");
	block.write(octal(spec.mode ?? (spec.type === "dir" ? 0o755 : 0o644), 8), 100, "ascii");
	block.write(octal(spec.uid ?? 1000, 8), 108, "ascii");
	block.write(octal(spec.gid ?? 1000, 8), 116, "ascii");
	block.write(octal(spec.sizeField ?? size, 12), 124, "ascii");
	block.write(octal(0, 12), 136, "ascii");
	block.fill(0x20, 148, 156);
	block.write(spec.flag ?? TYPE_FLAG[spec.type ?? "file"], 156, "ascii");
	if (spec.linkname) block.write(spec.linkname.slice(0, 100), 157, "utf8");
	block.write("ustar\0", 257, "ascii");
	block.write("00", 263, "ascii");
	if (spec.prefix) block.write(spec.prefix, 345, "utf8");
	if (!spec.skipChecksum) {
		let sum = 0;
		for (const byte of block) sum += byte;
		block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
	}
	return block;
}

export function paxRecords(records: Record<string, string>): Buffer {
	let out = "";
	for (const [key, value] of Object.entries(records)) {
		const body = ` ${key}=${value}\n`;
		let len = Buffer.byteLength(body) + 1;
		while (String(len).length + Buffer.byteLength(body) !== len)
			len = String(len).length + Buffer.byteLength(body);
		out += `${len}${body}`;
	}
	return Buffer.from(out);
}

export function buildTar(specs: TarSpec[], opts: { noEnd?: boolean } = {}): Buffer {
	const parts: Buffer[] = [];
	for (const spec of specs) {
		const content =
			typeof spec.content === "string"
				? Buffer.from(spec.content)
				: (spec.content ?? Buffer.alloc(0));
		const isData =
			spec.type === undefined ||
			spec.type === "file" ||
			spec.type === "pax" ||
			spec.type === "gnu-long" ||
			spec.type === "raw";
		const size = isData ? content.length : 0;
		parts.push(tarHeader(spec, size));
		if (isData && content.length > 0) {
			parts.push(content);
			const pad = (512 - (content.length % 512)) % 512;
			if (pad > 0) parts.push(Buffer.alloc(pad));
		}
	}
	if (!opts.noEnd) parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

export function buildTarGz(specs: TarSpec[]): Buffer {
	return gzipSync(buildTar(specs));
}

export type ZipSpec = {
	name: string;
	content?: Buffer | string;
	method?: 0 | 8;
	/** Unix mode including the file type bits (for example 0o120777 for a symlink). */
	unixMode?: number;
	madeByUnix?: boolean;
	flags?: number;
	/** Overrides of what the central directory declares. */
	declaredSize?: number;
	declaredCrc?: number;
	zip64?: boolean;
};

export function buildZip(specs: ZipSpec[]): Buffer {
	const locals: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const spec of specs) {
		const data =
			typeof spec.content === "string"
				? Buffer.from(spec.content)
				: (spec.content ?? Buffer.alloc(0));
		const method = spec.method ?? 8;
		const body = method === 8 && data.length > 0 ? deflateRawSync(data) : data;
		const name = Buffer.from(spec.name);
		const crc = spec.declaredCrc ?? crc32(data);
		const size = spec.declaredSize ?? data.length;
		const flags = spec.flags ?? 0;
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(flags, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, body);
		const cd = Buffer.alloc(46);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(((spec.madeByUnix === false ? 0 : 3) << 8) | 20, 4);
		cd.writeUInt16LE(20, 6);
		cd.writeUInt16LE(flags, 8);
		cd.writeUInt16LE(method, 10);
		cd.writeUInt32LE(crc, 16);
		cd.writeUInt32LE(spec.zip64 ? 0xffffffff : body.length, 20);
		cd.writeUInt32LE(spec.zip64 ? 0xffffffff : size, 24);
		cd.writeUInt16LE(name.length, 28);
		const unix = spec.unixMode ?? (spec.name.endsWith("/") ? 0o040755 : 0o100644);
		cd.writeUInt32LE((unix << 16) >>> 0, 38);
		cd.writeUInt32LE(offset, 42);
		central.push(cd, name);
		offset += 30 + name.length + body.length;
	}
	const cdBuf = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(specs.length, 8);
	end.writeUInt16LE(specs.length, 10);
	end.writeUInt32LE(cdBuf.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cdBuf, end]);
}
