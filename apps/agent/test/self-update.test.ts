import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentUpdateOp, createSelfUpdater, type ReleaseDownloader } from "../src/self-update";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const artifact = Buffer.from("agent package bytes");
const sha = createHash("sha256").update(artifact).digest("hex");
const NAME = "berth-agent-1.2.0-linux-amd64.tar.gz";

function setup(
	over: {
		manifest?: Record<string, unknown>;
		artifactBytes?: Buffer;
		wrongKey?: boolean;
		current?: string;
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "wcws-selfupdate-"));
	dirs.push(dir);
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const other = generateKeyPairSync("ed25519").publicKey;
	const manifest = JSON.stringify({
		schema: 1,
		product: "wcws-control",
		version: "1.2.0",
		channel: "stable",
		publishedAt: "2026-01-01T00:00:00.000Z",
		minimumFromVersion: "0.0.0",
		notes: "n",
		migrationNotes: "m",
		artifacts: [{ kind: "agent", name: NAME, size: artifact.length, sha256: sha }],
		...over.manifest,
	});
	const files = {
		"release.json": Buffer.from(manifest),
		"release.json.sig": Buffer.from(
			sign(null, Buffer.from(manifest), privateKey).toString("base64"),
		),
		artifact: over.artifactBytes ?? artifact,
	};
	const download: ReleaseDownloader = async (_grant, file, dest) => {
		const bytes = files[file];
		writeFileSync(dest, bytes);
		return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
	};
	const updater = createSelfUpdater({
		dir: join(dir, "updates"),
		currentVersion: over.current ?? "1.1.0",
		loadKeys: async () => [
			(over.wrongKey ? other : publicKey).export({ type: "spki", format: "pem" }).toString(),
		],
		download,
		now: () => new Date("2026-06-01T00:00:00Z"),
	});
	const op: AgentUpdateOp = {
		kind: "agent.update",
		version: "1.2.0",
		artifactName: NAME,
		sizeBytes: artifact.length,
		sha256: sha,
		grantId: "g".repeat(24),
	};
	return { dir: join(dir, "updates"), updater, op };
}
const signal = new AbortController().signal;

describe("agent.update", () => {
	it("stages the verified files and writes pending.json last", async () => {
		const { dir, updater, op } = setup();
		await expect(updater(op, signal)).resolves.toEqual({ status: "staged", version: "1.2.0" });
		expect(readFileSync(join(dir, "staged", "artifact.tar.gz"))).toEqual(artifact);
		expect(JSON.parse(readFileSync(join(dir, "pending.json"), "utf8")).version).toBe("1.2.0");
	});
	it("refuses a manifest signed by another key and stages nothing", async () => {
		const { dir, updater, op } = setup({ wrongKey: true });
		await expect(updater(op, signal)).rejects.toThrow(/could not be verified/);
		expect(existsSync(join(dir, "pending.json"))).toBe(false);
		expect(existsSync(join(dir, "staged"))).toBe(false);
	});
	it("refuses a package whose digest differs from the signed one", async () => {
		const { dir, updater, op } = setup({ artifactBytes: Buffer.from("tampered package!!!") });
		await expect(updater(op, signal)).rejects.toThrow();
		expect(existsSync(join(dir, "pending.json"))).toBe(false);
	});
	it("refuses a command that disagrees with the signed manifest", async () => {
		const { updater, op } = setup();
		await expect(updater({ ...op, sha256: "b".repeat(64) }, signal)).rejects.toThrow(
			/does not match/,
		);
	});
	it("refuses downgrades and treats the same version as done", async () => {
		const down = setup({ current: "1.3.0" });
		await expect(down.updater(down.op, signal)).rejects.toThrow(/downgrade/);
		const same = setup({ current: "1.2.0" });
		await expect(same.updater(same.op, signal)).resolves.toEqual({
			status: "current",
			version: "1.2.0",
		});
	});
	it("will not stage a second update while one waits", async () => {
		const { updater, op } = setup();
		await updater(op, signal);
		await expect(updater(op, signal)).rejects.toThrow(/already staged/);
	});
});
