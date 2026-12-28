import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildTar } from "../src/tar";

const field = (block: Buffer, from: number, to: number) =>
	block.subarray(from, to).toString("ascii").replace(/\0.*$/s, "");

describe("buildTar", () => {
	const archive = buildTar([
		{ type: "dir", name: "certs", mode: 0o700, uid: 65532, gid: 65533 },
		{
			type: "file",
			name: "certs/a.key",
			mode: 0o600,
			uid: 65532,
			gid: 65533,
			content: Buffer.from("hello"),
		},
	]);

	it("writes ustar headers with names, modes, owners and sizes", () => {
		const dir = archive.subarray(0, 512);
		expect(field(dir, 0, 100)).toBe("certs/");
		expect(field(dir, 100, 108)).toBe("0000700");
		expect(field(dir, 108, 116)).toBe(Number(65532).toString(8).padStart(7, "0"));
		expect(field(dir, 116, 124)).toBe(Number(65533).toString(8).padStart(7, "0"));
		expect(field(dir, 124, 136)).toBe("00000000000");
		expect(field(dir, 156, 157)).toBe("5");
		expect(field(dir, 257, 263)).toBe("ustar");

		const file = archive.subarray(512, 1024);
		expect(field(file, 0, 100)).toBe("certs/a.key");
		expect(field(file, 100, 108)).toBe("0000600");
		expect(field(file, 124, 136)).toBe("00000000005");
		expect(field(file, 156, 157)).toBe("0");
		expect(archive.subarray(1024, 1029).toString()).toBe("hello");
	});

	it("pads content to a whole block and ends with two zero blocks", () => {
		expect(archive.length).toBe(512 * 2 + 512 + 1024);
		expect(archive.subarray(archive.length - 1024).every((b) => b === 0)).toBe(true);
		expect(archive.length % 512).toBe(0);
	});

	it("computes a valid header checksum", () => {
		for (const at of [0, 512]) {
			const block = Buffer.from(archive.subarray(at, at + 512));
			const stored = Number.parseInt(field(block, 148, 156).trim(), 8);
			block.fill(0x20, 148, 156);
			let sum = 0;
			for (const byte of block) sum += byte;
			expect(stored).toBe(sum);
		}
	});

	it("is read back by tar with the same names, modes and owners", () => {
		const listed = spawnSync("tar", ["-tvf", "-"], { input: archive, encoding: "utf8" });
		expect(listed.status).toBe(0);
		expect(listed.stdout).toContain("drwx------");
		expect(listed.stdout).toContain("-rw-------");
		expect(listed.stdout).toContain("certs/a.key");
	});

	it("is deterministic", () => {
		expect(
			buildTar([{ type: "dir", name: "./", mode: 0o550, uid: 1, gid: 2 }]).equals(
				buildTar([{ type: "dir", name: "./", mode: 0o550, uid: 1, gid: 2 }]),
			),
		).toBe(true);
	});

	it("writes an empty file as a header only", () => {
		const empty = buildTar([
			{ type: "file", name: "e", mode: 0o440, uid: 1, gid: 1, content: Buffer.alloc(0) },
		]);
		expect(empty.length).toBe(512 + 1024);
	});

	it("refuses names over 100 bytes, directory slash included", () => {
		const entry = (name: string, type: "file" | "dir") =>
			type === "file"
				? ({ type, name, mode: 0o600, uid: 1, gid: 1, content: Buffer.alloc(0) } as const)
				: ({ type, name, mode: 0o700, uid: 1, gid: 1 } as const);
		expect(() => buildTar([entry("a".repeat(100), "file")])).not.toThrow();
		expect(() => buildTar([entry("a".repeat(101), "file")])).toThrow(/longer than 100/);
		expect(() => buildTar([entry("a".repeat(100), "dir")])).toThrow(/longer than 100/);
		expect(() => buildTar([entry("é".repeat(51), "file")])).toThrow(/longer than 100/);
	});

	it("refuses unsafe names and out of range numbers", () => {
		const file = (name: string, mode = 0o600, uid = 1) =>
			buildTar([{ type: "file", name, mode, uid, gid: 1, content: Buffer.alloc(0) }]);
		expect(() => file("/abs")).toThrow(/relative/);
		expect(() => file("")).toThrow(/relative/);
		expect(() => file("a/../b")).toThrow(/\.\./);
		expect(() => file("a\0b")).toThrow(/relative/);
		expect(() => file("a", 0o10000)).toThrow(/mode/);
		expect(() => file("a", 0o600, -1)).toThrow(/uid/);
		expect(() => file("a", 0o600, 0o7777777 + 1)).toThrow(/uid/);
	});
});
