import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	readlink,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ARCHIVE_LIMITS } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	EntryChecker,
	extractArchive,
	guardTar,
	inspectArchive,
	normalizeEntryPath,
	resolveLinkInside,
	sniffFile,
	sniffFormat,
	TarParser,
	UPLOAD_POLICY,
} from "../src";
import { buildTar, buildTarGz, buildZip, paxRecords, type TarSpec, type ZipSpec } from "./builders";

const limits = { ...ARCHIVE_LIMITS };
const VOLUME_POLICY = {
	limits: { ...limits, maxEntries: 10_000_000, maxExpandedBytes: 2 ** 41, maxFileBytes: 2 ** 41 },
	symlinks: "any" as const,
	rejectSpecialModes: true,
	allowSpecialDirModes: true,
	caseCollisions: "allow" as const,
};

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "wcws-archive-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function writeTemp(name: string, data: Buffer): Promise<string> {
	const file = join(dir, name);
	await writeFile(file, data);
	return file;
}

async function drain(source: AsyncIterable<Buffer>): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of source) chunks.push(chunk);
	return Buffer.concat(chunks);
}

async function* chunked(data: Buffer, size: number): AsyncGenerator<Buffer> {
	for (let i = 0; i < data.length; i += size) yield data.subarray(i, i + size);
}

const REJECT = /not acceptable/;

describe("path rules", () => {
	it("normalizes harmless names", () => {
		expect(normalizeEntryPath("./a//b/./c.txt", limits)).toBe("a/b/c.txt");
		expect(normalizeEntryPath("./", limits)).toBeNull();
		expect(normalizeEntryPath("dir/", limits)).toBe("dir");
	});

	it.each([
		["absolute", "/etc/passwd"],
		["drive letter", "C:/Windows/x"],
		["dot dot", "a/../../b"],
		["leading dot dot", "../x"],
		["backslash", "a\\b"],
		["control char", "a\u0001b"],
		["nul", "a\0b"],
	])("refuses %s", (_label, name) => {
		expect(() => normalizeEntryPath(name, limits)).toThrow(REJECT);
	});

	it("refuses over-long and over-deep paths", () => {
		expect(() => normalizeEntryPath("a".repeat(600), limits)).toThrow(REJECT);
		expect(() => normalizeEntryPath(Array(40).fill("d").join("/"), limits)).toThrow(REJECT);
	});

	it("resolves link targets against the link's directory", () => {
		expect(resolveLinkInside("a/link", "../b")).toBe("b");
		expect(resolveLinkInside("a/link", "../../b")).toBeNull();
		expect(resolveLinkInside("a/link", "/etc/passwd")).toBeNull();
		expect(resolveLinkInside("link", "..")).toBeNull();
	});
});

describe("TarParser", () => {
	it("reads files, directories, links, pax paths and GNU long names", () => {
		const longName = `${"nested/".repeat(20)}file.txt`;
		const tar = buildTar([
			{ name: "src", type: "dir" },
			{ name: "src/a.txt", content: "hello" },
			{ name: "src/link", type: "symlink", linkname: "a.txt" },
			{ name: "PaxHeader", type: "pax", content: paxRecords({ path: "pax/long-name.txt" }) },
			{ name: "ignored", content: "pax" },
			{ name: "././@LongLink", type: "gnu-long", content: `${longName}\0` },
			{ name: "truncated", content: "gnu" },
		]);
		const parser = new TarParser();
		const events = [...parser.push(tar)];
		parser.finish();
		const names = events.flatMap((e) => (e.type === "entry" ? [e.header.name] : []));
		expect(names).toEqual(["src/", "src/a.txt", "src/link", "pax/long-name.txt", longName]);
		const bodies = events.filter((e) => e.type === "data").map((e) => e.chunk.toString());
		expect(bodies).toEqual(["hello", "pax", "gnu"]);
	});

	it("is chunk-size independent", () => {
		const tar = buildTar([
			{ name: "a.txt", content: "x".repeat(1500) },
			{ name: "b", type: "dir" },
		]);
		for (const size of [1, 7, 511, 512, 513, 4096]) {
			const parser = new TarParser();
			let count = 0;
			let bytes = 0;
			for (let i = 0; i < tar.length; i += size) {
				for (const e of parser.push(tar.subarray(i, i + size))) {
					if (e.type === "entry") count++;
					if (e.type === "data") bytes += e.chunk.length;
				}
			}
			parser.finish();
			expect([size, count, bytes]).toEqual([size, 2, 1500]);
		}
	});

	it.each<[string, TarSpec]>([
		["a character device", { name: "dev/null", type: "char" }],
		["a block device", { name: "dev/sda", type: "block" }],
		["a FIFO", { name: "pipe", type: "fifo" }],
		["an unknown type", { name: "x", flag: "S" }],
		["a bad checksum", { name: "x", content: "1", skipChecksum: true }],
	])("refuses %s", (_label, spec) => {
		expect(() => new TarParser().push(buildTar([spec]))).toThrow(REJECT);
	});

	it("refuses data after the end marker and truncated archives", () => {
		const good = buildTar([{ name: "a", content: "x" }]);
		const parser = new TarParser();
		parser.push(good);
		expect(() => parser.push(Buffer.from("trailing"))).toThrow(REJECT);
		const cut = new TarParser();
		cut.push(good.subarray(0, 700));
		expect(() => cut.finish()).toThrow(REJECT);
		const noEnd = new TarParser();
		noEnd.push(buildTar([{ name: "a", content: "x" }], { noEnd: true }));
		expect(() => noEnd.finish()).toThrow(REJECT);
	});

	it("refuses binary-encoded sizes", () => {
		const header = buildTar([{ name: "big", content: "x" }]).subarray(0, 512);
		header[124] = 0x80;
		expect(() => new TarParser().push(header)).toThrow(REJECT);
	});

	it("ignores a global pax header, as git archive writes", () => {
		const tar = buildTar([
			{ name: "pax_global_header", flag: "g", content: paxRecords({ comment: "0123456789" }) },
			{ name: "a.txt", content: "x" },
		]);
		const parser = new TarParser();
		const events = parser.push(tar);
		parser.finish();
		expect(events.filter((e) => e.type === "entry")).toHaveLength(1);
	});
});

describe("EntryChecker", () => {
	const file = (name: string, extra: Partial<Parameters<EntryChecker["check"]>[0]> = {}) => ({
		name,
		kind: "file" as const,
		size: 1,
		...extra,
	});

	it("accepts a plain tree", () => {
		const checker = new EntryChecker();
		expect(checker.check({ name: "src/", kind: "dir", size: 0 })?.path).toBe("src");
		expect(checker.check(file("src/a.txt"))?.path).toBe("src/a.txt");
		expect(checker.check({ name: "./", kind: "dir", size: 0 })).toBeNull();
	});

	it("refuses duplicates, case collisions and writes below links or files", () => {
		const c1 = new EntryChecker();
		c1.check(file("a"));
		expect(() => c1.check(file("a"))).toThrow(REJECT);
		expect(() => c1.check(file("A"))).toThrow(REJECT);
		expect(() => c1.check(file("a/b"))).toThrow(REJECT);
		const c2 = new EntryChecker();
		c2.check({ name: "lnk", kind: "symlink", size: 0, linkTarget: "target" });
		expect(() => c2.check(file("lnk/passwd"))).toThrow(REJECT);
	});

	it("refuses links that leave the root and hard links to nothing", () => {
		const checker = new EntryChecker();
		expect(() =>
			checker.check({ name: "l", kind: "symlink", size: 0, linkTarget: "../../etc/passwd" }),
		).toThrow(REJECT);
		expect(() =>
			checker.check({ name: "l2", kind: "symlink", size: 0, linkTarget: "/etc/passwd" }),
		).toThrow(REJECT);
		expect(() =>
			checker.check({ name: "h", kind: "hardlink", size: 0, linkTarget: "missing" }),
		).toThrow(REJECT);
		checker.check(file("real"));
		expect(checker.check({ name: "h2", kind: "hardlink", size: 0, linkTarget: "real" })?.path).toBe(
			"h2",
		);
	});

	it("enforces the entry, size and special-bit limits", () => {
		const small = new EntryChecker({
			...UPLOAD_POLICY,
			limits: { ...limits, maxEntries: 2, maxExpandedBytes: 10, maxFileBytes: 8 },
		});
		small.check(file("a", { size: 6 }));
		expect(() => small.check(file("b", { size: 9 }))).toThrow(REJECT);
		expect(() => small.check(file("c", { size: 5 }))).toThrow(REJECT);
		expect(() => new EntryChecker().check(file("s", { mode: 0o4755 }))).toThrow(REJECT);
	});
});

describe("guardTar", () => {
	it("passes a clean archive through byte for byte", async () => {
		const tar = buildTar([
			{ name: "data", type: "dir" },
			{ name: "data/file.bin", content: Buffer.alloc(3000, 7) },
			{ name: "data/abs", type: "symlink", linkname: "/var/lib/other" },
		]);
		const out = await drain(guardTar(chunked(tar, 1000), VOLUME_POLICY));
		expect(out.equals(tar)).toBe(true);
	});

	it.each<[string, TarSpec[]]>([
		["a traversal path", [{ name: "../escape", content: "x" }]],
		["an absolute path", [{ name: "/etc/cron.d/x", content: "x" }]],
		[
			"a write through a symlink",
			[
				{ name: "l", type: "symlink", linkname: "/etc" },
				{ name: "l/passwd", content: "x" },
			],
		],
		["a hard link to nowhere", [{ name: "h", type: "hardlink", linkname: "/etc/shadow" }]],
		["a device node", [{ name: "d", type: "char" }]],
		["a setuid file", [{ name: "bin/su", content: "x", mode: 0o4755 }]],
		["a setgid file", [{ name: "bin/sg", content: "x", mode: 0o2755 }]],
		["a setuid directory", [{ name: "d", type: "dir", mode: 0o4755 }]],
	])("rejects %s", async (_label, specs) => {
		await expect(drain(guardTar(chunked(buildTar(specs), 700), VOLUME_POLICY))).rejects.toThrow(
			REJECT,
		);
	});

	it("keeps setgid and sticky directories restorable", async () => {
		const tar = buildTar([
			{ name: "shared", type: "dir", mode: 0o2775 },
			{ name: "tmp", type: "dir", mode: 0o1777 },
		]);
		const out = await drain(guardTar(chunked(tar, 700), VOLUME_POLICY));
		expect(out.equals(tar)).toBe(true);
		await expect(
			drain(guardTar(chunked(tar, 700), { ...VOLUME_POLICY, allowSpecialDirModes: false })),
		).rejects.toThrow(REJECT);
	});

	it("rejects an archive that stops early", async () => {
		const tar = buildTar([{ name: "a", content: "x".repeat(2000) }]);
		await expect(
			drain(guardTar(chunked(tar.subarray(0, 1300), 500), VOLUME_POLICY)),
		).rejects.toThrow(REJECT);
	});
});

describe("sniffing", () => {
	it("tells zip from gzip from anything else", async () => {
		expect(sniffFormat(buildZip([{ name: "a", content: "x" }]).subarray(0, 8))).toBe("zip");
		expect(sniffFormat(gzipSync("x").subarray(0, 8))).toBe("tar.gz");
		expect(sniffFormat(Buffer.from("#!/bin/sh\n"))).toBeNull();
		expect(sniffFormat(Buffer.from("PK"))).toBeNull();
		expect(await sniffFile(await writeTemp("a.zip", buildZip([{ name: "a", content: "x" }])))).toBe(
			"zip",
		);
	});
});

const zipCases: Array<[string, ZipSpec[]]> = [
	["a traversal path", [{ name: "../evil.txt", content: "x" }]],
	["an absolute path", [{ name: "/etc/passwd", content: "x" }]],
	["a Windows path", [{ name: "a\\..\\b.txt", content: "x" }]],
	["a symlink out of the tree", [{ name: "l", content: "../../etc/passwd", unixMode: 0o120777 }]],
	["an absolute symlink", [{ name: "l", content: "/etc/passwd", unixMode: 0o120777 }]],
	["a device node", [{ name: "null", content: "", unixMode: 0o020666 }]],
	["an encrypted entry", [{ name: "a", content: "x", flags: 1 }]],
	["a zip64 entry", [{ name: "a", content: "x", zip64: true }]],
	["a setuid file", [{ name: "su", content: "x", unixMode: 0o104755 }]],
];

describe("zip uploads", () => {
	it("lists and extracts a normal archive", async () => {
		const file = await writeTemp(
			"ok.zip",
			buildZip([
				{ name: "app/", content: "" },
				{ name: "app/Dockerfile", content: "FROM scratch\n" },
				{ name: "app/package.json", content: "{}", method: 0 },
				{ name: "app/current", content: "package.json", unixMode: 0o120777 },
			]),
		);
		const summary = await inspectArchive(file, "zip");
		expect(summary.entries).toBe(4);
		expect(summary.detected).toEqual({
			dockerfile: true,
			packageJson: true,
			indexHtml: false,
			rootDir: "app",
		});
		const out = join(dir, "out");
		await mkdir(out);
		const result = await extractArchive(file, "zip", out);
		expect(result.files).toBe(2);
		expect(await readFile(join(out, "app/Dockerfile"), "utf8")).toBe("FROM scratch\n");
		expect(await readlink(join(out, "app/current"))).toBe("package.json");
	});

	it.each(zipCases)("refuses %s", async (_label, specs) => {
		const file = await writeTemp("bad.zip", buildZip(specs));
		await expect(inspectArchive(file, "zip")).rejects.toThrow(REJECT);
	});

	it("refuses a decompression bomb by its declared expansion", async () => {
		const file = await writeTemp(
			"bomb.zip",
			buildZip([{ name: "zeros.bin", content: Buffer.alloc(40 * 1024 * 1024) }]),
		);
		await expect(inspectArchive(file, "zip")).rejects.toThrow(/bomb/);
	});

	it("refuses a zip whose entries lie about their size or checksum while extracting", async () => {
		const out = join(dir, "lie");
		await mkdir(out);
		const bigger = await writeTemp(
			"lie1.zip",
			buildZip([{ name: "a.txt", content: "0123456789", declaredSize: 3 }]),
		);
		await expect(extractArchive(bigger, "zip", out)).rejects.toThrow(REJECT);
		const out2 = join(dir, "lie2");
		await mkdir(out2);
		const badCrc = await writeTemp(
			"lie2.zip",
			buildZip([{ name: "a.txt", content: "0123456789", declaredCrc: 1 }]),
		);
		await expect(extractArchive(badCrc, "zip", out2)).rejects.toThrow(/checksum/);
	});

	it("refuses files that are not zips and too many entries", async () => {
		await expect(
			inspectArchive(await writeTemp("x.zip", Buffer.from("not a zip at all, sorry")), "zip"),
		).rejects.toThrow(REJECT);
		const file = await writeTemp(
			"many.zip",
			buildZip(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, content: "x" }))),
		);
		await expect(inspectArchive(file, "zip", { ...limits, maxEntries: 3 })).rejects.toThrow(REJECT);
	});
});

describe("tar.gz uploads", () => {
	it("lists and extracts, keeping safe links and dropping special bits of directories", async () => {
		const file = await writeTemp(
			"ok.tar.gz",
			buildTarGz([
				{ name: "site", type: "dir" },
				{ name: "site/index.html", content: "<h1>hi</h1>" },
				{ name: "site/home", type: "symlink", linkname: "index.html" },
				{ name: "site/copy", type: "hardlink", linkname: "site/index.html" },
			]),
		);
		const summary = await inspectArchive(file, "tar.gz");
		expect(summary.detected.indexHtml).toBe(true);
		expect(summary.detected.rootDir).toBe("site");
		const out = join(dir, "out");
		await mkdir(out);
		await extractArchive(file, "tar.gz", out);
		expect(await readFile(join(out, "site/copy"), "utf8")).toBe("<h1>hi</h1>");
		expect((await lstat(join(out, "site/home"))).isSymbolicLink()).toBe(true);
		expect(await readdir(join(out, "site"))).toHaveLength(3);
	});

	it.each<[string, TarSpec[]]>([
		["a traversal path", [{ name: "../../x", content: "x" }]],
		["an absolute path", [{ name: "/tmp/x", content: "x" }]],
		["a symlink out of the tree", [{ name: "l", type: "symlink", linkname: "../../.." }]],
		[
			"a write below a symlink",
			[
				{ name: "d", type: "dir" },
				{ name: "d/l", type: "symlink", linkname: "." },
				{ name: "d/l/f", content: "x" },
			],
		],
		["a device node", [{ name: "tty", type: "char" }]],
	])("refuses %s and writes nothing outside", async (_label, specs) => {
		const file = await writeTemp("bad.tar.gz", buildTarGz(specs));
		await expect(inspectArchive(file, "tar.gz")).rejects.toThrow(REJECT);
		const out = join(dir, "contained");
		await mkdir(out);
		await expect(extractArchive(file, "tar.gz", out)).rejects.toThrow(REJECT);
		await expect(lstat(join(dir, "x"))).rejects.toThrow();
	});

	it("refuses a gzip bomb, a damaged gzip and a gzip that is not a tar", async () => {
		const bomb = await writeTemp("bomb.tar.gz", gzipSync(Buffer.alloc(80 * 1024 * 1024)));
		await expect(inspectArchive(bomb, "tar.gz")).rejects.toThrow(REJECT);
		const damaged = gzipSync(buildTar([{ name: "a", content: "x" }])).subarray(0, 40);
		await expect(inspectArchive(await writeTemp("d.tar.gz", damaged), "tar.gz")).rejects.toThrow(
			REJECT,
		);
		const notTar = await writeTemp("n.tar.gz", gzipSync(Buffer.from("just some text".repeat(100))));
		await expect(inspectArchive(notTar, "tar.gz")).rejects.toThrow(REJECT);
	});

	it("refuses an empty archive", async () => {
		const empty = await writeTemp("e.tar.gz", gzipSync(Buffer.alloc(1024)));
		await expect(inspectArchive(empty, "tar.gz")).rejects.toThrow(/no files/);
	});
});
