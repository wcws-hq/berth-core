import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { AppError } from "@wcws/shared";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runVolumeBackup, runVolumeRestore, volumeObjectKeyFor } from "../src/backup/volume";
import { FakeRuntime } from "./helpers/fake-runtime";
import { ref } from "./helpers/fixtures";
import { Harness } from "./helpers/harness";

const NOW = Date.UTC(2026, 10, 14, 9, 30, 15);
const targets = {
	untaggedImages: false,
	danglingImages: true,
	unusedImages: false,
	buildCache: false,
	stoppedContainers: false,
	unusedVolumes: false,
};

/** A tar with a regular file, written by hand (names under 100 bytes). */
function tar(name: string, content: string): Buffer {
	const block = Buffer.alloc(512);
	block.write(name, 0);
	block.write("0000644\0", 100);
	block.write("0000000\0", 108);
	block.write("0000000\0", 116);
	block.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
	block.write("00000000000\0", 136);
	block.fill(0x20, 148, 156);
	block.write("0", 156);
	block.write("ustar\0", 257);
	block.write("00", 263);
	let sum = 0;
	for (const b of block) sum += b;
	block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	const body = Buffer.alloc(512);
	body.write(content);
	return Buffer.concat([block, body, Buffer.alloc(1024)]);
}

describe("node.resources and node.prune ops", () => {
	let h: Harness;
	beforeEach(async () => {
		h = await Harness.create();
	});
	afterEach(async () => {
		await h.dispose();
	});

	it("answers node.resources with a validated list", async () => {
		const result = await h.run({ kind: "node.resources" });
		expect(result).toMatchObject({ ok: true, data: { runtime: "docker", containers: [] } });
	});

	it("passes explicit targets to the runtime and returns the result", async () => {
		const result = await h.run({ kind: "node.prune", targets, dryRun: true, confirm: false });
		expect(result.ok).toBe(true);
		expect(h.runtime.callsTo("prune")[0]?.args[0]).toEqual({
			targets,
			dryRun: true,
			confirm: false,
		});
	});

	it("refuses unused volumes without confirm and never reaches the runtime", async () => {
		const result = await h.run({
			kind: "node.prune",
			targets: { ...targets, unusedVolumes: true },
			dryRun: false,
			confirm: false,
		});
		expect(result).toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
		expect(h.runtime.callsTo("prune")).toHaveLength(0);
	});

	it("refuses an empty selection, build cache on a non-building node, and malformed targets", async () => {
		const none = { ...targets, danglingImages: false };
		expect(
			await h.run({ kind: "node.prune", targets: none, dryRun: false, confirm: false }),
		).toMatchObject({
			ok: false,
		});
		const noBuild = await Harness.create({ capabilities: ["deploy", "backup"] });
		const cache = await noBuild.run({
			kind: "node.prune",
			targets: { ...targets, buildCache: true },
			dryRun: false,
			confirm: false,
		});
		expect(cache).toMatchObject({ ok: false, error: { code: "BAD_REQUEST" } });
		await noBuild.dispose();
		// A target that is not a boolean is dropped by the schema before the command is signed.
		expect(() =>
			h.sign({
				kind: "node.prune",
				targets: { ...targets, unusedImages: "yes" },
				dryRun: false,
				confirm: false,
			} as never),
		).toThrow();
	});
});

describe("volume backup and restore", () => {
	let dataDir: string;
	let runtime: FakeRuntime;
	let identity: string;
	let recipient: string;
	const deps = () => ({
		runtime,
		dataDir,
		clock: { now: () => NOW },
		signal: new AbortController().signal,
	});
	const base = () => ({
		backupRunId: "brn_1",
		ref: ref("files"),
		volume: "uploads",
		mountPath: "/data",
		destination: { type: "local" as const, path: "vol" },
	});

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "wcws-volume-"));
		runtime = new FakeRuntime();
		identity = await generateIdentity();
		recipient = await identityToRecipient(identity);
	});
	afterEach(async () => {
		await rm(dataDir, { recursive: true, force: true });
	});

	it("stores an encrypted archive under the service prefix and reports size and digest", async () => {
		runtime.volumeArchiveImpl = async () => Readable.from([tar("a.txt", "hello")]);
		const out = await runVolumeBackup(
			{ kind: "volume.backup", ...base(), ageRecipient: recipient },
			deps(),
		);
		expect(out.objectKey).toBe(volumeObjectKeyFor(ref("files"), "uploads", "brn_1", NOW));
		expect(out.objectKey).toMatch(
			/^acme-co\/shop\/prod\/files\/volumes\/uploads\/.+-brn_1\.tar\.age$/,
		);
		const stored = join(dataDir, "backups", "vol", out.objectKey);
		const bytes = await readFile(stored);
		expect(bytes.length).toBe(out.sizeBytes);
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(out.sha256);
		expect(bytes.includes(Buffer.from("hello"))).toBe(false);
	});

	it("keeps nothing when the archive stream fails midway", async () => {
		runtime.volumeArchiveImpl = async () =>
			Readable.from(
				(async function* () {
					yield tar("a.txt", "hello").subarray(0, 600);
					throw new AppError("RUNTIME_ERROR", "tar exited with code 2");
				})(),
			);
		await expect(
			runVolumeBackup({ kind: "volume.backup", ...base(), ageRecipient: recipient }, deps()),
		).rejects.toThrow(/tar exited/);
		const left = await readdir(join(dataDir, "backups", "vol"), { recursive: true }).catch(
			() => [],
		);
		expect(left.filter((f) => String(f).endsWith(".age"))).toHaveLength(0);
	});

	it("restores through the runtime after the digest check, and refuses a mismatching digest", async () => {
		runtime.volumeArchiveImpl = async () => Readable.from([tar("a.txt", "hello")]);
		const made = await runVolumeBackup(
			{ kind: "volume.backup", ...base(), ageRecipient: recipient },
			deps(),
		);
		let restored = "";
		runtime.volumeRestoreImpl = async (_r, _v, stream, opts) => {
			for await (const c of stream) restored += (c as Buffer).toString("latin1");
			await opts.verify?.();
		};
		const op = {
			kind: "volume.restore" as const,
			...base(),
			source: base().destination,
			objectKey: made.objectKey,
			ageIdentity: identity,
			sha256: made.sha256,
			sizeBytes: made.sizeBytes,
		};
		await runVolumeRestore(op, deps());
		expect(restored).toContain("hello");
		await expect(runVolumeRestore({ ...op, sha256: "0".repeat(64) }, deps())).rejects.toThrow(
			/does not match/,
		);
		await expect(
			runVolumeRestore({ ...op, sizeBytes: made.sizeBytes + 1 }, deps()),
		).rejects.toThrow(/does not match/);
		await expect(
			runVolumeRestore({ ...op, ageIdentity: await generateIdentity() }, deps()),
		).rejects.toThrow();
	});
});
