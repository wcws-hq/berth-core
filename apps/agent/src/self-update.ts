import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ReleaseVerificationError, verifyReleaseManifest } from "@wcws/crypto";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	artifactOf,
	checkUpgradePath,
	compareVersions,
	type Op,
	RELEASE_MANIFEST_MAX_BYTES,
	RELEASE_SIGNATURE_MAX_BYTES,
	type ReleaseManifest,
} from "@wcws/shared";
import { writeFileAtomic } from "./config";

const log = getLogger("agent.self-update");

/** A staged update that nobody picked up after this long is replaced by a new one instead of blocking it. */
const STALE_PENDING_MS = 15 * 60_000;

type ReleaseFile = "release.json" | "release.json.sig" | "artifact";
export type AgentUpdateOp = Extract<Op, { kind: "agent.update" }>;

/** Downloads one file of a release from the control plane (mutual TLS, size capped) into a new file. */
export type ReleaseDownloader = (
	grantId: string,
	file: ReleaseFile,
	dest: string,
	opts: { maxBytes: number; signal: AbortSignal },
) => Promise<{ sha256: string; bytes: number }>;

type AgentUpdateResult = { status: "staged" | "current"; version: string };
export type SelfUpdater = (op: AgentUpdateOp, signal: AbortSignal) => Promise<AgentUpdateResult>;

export type SelfUpdateOptions = {
	/** `<data dir>/updates`. The root-owned `wcws-agent-swap` units watch `pending.json` here. */
	dir: string;
	/** The version this agent runs; nothing older or equal is ever staged. */
	currentVersion: string;
	/** PEM text of the pinned release keys, read per update so a rotated key file is picked up. */
	loadKeys: () => Promise<string[]>;
	download: ReleaseDownloader;
	now?: () => Date;
};

const violation = (message: string): AppError => new AppError("POLICY_VIOLATION", message);

/**
 * The agent's side of an update. Everything it is told is checked again against the signed manifest it downloads
 * itself from the control plane over its mutual TLS channel (never from the internet): the Ed25519 signature
 * against the pinned key, the version, the artifact name, size and SHA-256. A version that is not newer than the
 * running one is refused. Only then are the three files staged and `pending.json` written, which is what the
 * root-owned systemd path unit waits for; that helper verifies everything once more before it replaces any file.
 */
export function createSelfUpdater(opts: SelfUpdateOptions): SelfUpdater {
	const now = opts.now ?? (() => new Date());
	return async (op, signal) => {
		const order = compareVersions(op.version, opts.currentVersion);
		if (order < 0) {
			throw violation(
				`Refusing to downgrade this agent from ${opts.currentVersion} to ${op.version}.`,
			);
		}
		if (order === 0) return { status: "current", version: op.version };

		await mkdir(opts.dir, { recursive: true, mode: 0o700 });
		const pending = join(opts.dir, "pending.json");
		const waiting = await stat(pending).catch(() => null);
		if (waiting && now().getTime() - waiting.mtimeMs < STALE_PENDING_MS) {
			throw new AppError(
				"CONFLICT",
				"An update is already staged and waiting for the node to restart.",
			);
		}
		// Leftovers of an earlier attempt that died half way.
		for (const name of await readdir(opts.dir)) {
			if (name.startsWith("incoming-"))
				await rm(join(opts.dir, name), { recursive: true, force: true });
		}

		const work = join(opts.dir, `incoming-${randomBytes(6).toString("hex")}`);
		await mkdir(work, { mode: 0o700 });
		let handedOver = false;
		try {
			const manifestPath = join(work, "release.json");
			const signaturePath = join(work, "release.json.sig");
			await opts.download(op.grantId, "release.json", manifestPath, {
				maxBytes: RELEASE_MANIFEST_MAX_BYTES,
				signal,
			});
			await opts.download(op.grantId, "release.json.sig", signaturePath, {
				maxBytes: RELEASE_SIGNATURE_MAX_BYTES,
				signal,
			});
			let manifest: ReleaseManifest;
			try {
				manifest = verifyReleaseManifest({
					manifest: await readFile(manifestPath),
					signature: await readFile(signaturePath, "utf8"),
					keys: await opts.loadKeys(),
					now: now(),
				});
			} catch (e) {
				if (e instanceof ReleaseVerificationError) {
					log.warn({ reason: e.reason }, "release manifest refused");
					throw violation(`The release could not be verified: ${e.message}`);
				}
				throw e;
			}
			if (manifest.version !== op.version) {
				throw violation("The signed release is not the version this command names.");
			}
			const artifact = artifactOf(manifest, "agent");
			if (
				!artifact ||
				artifact.name !== op.artifactName ||
				artifact.sha256 !== op.sha256 ||
				artifact.size !== op.sizeBytes
			) {
				throw violation("The command does not match the agent package in the signed release.");
			}
			// The signed manifest is the authority on the version too: never move to anything not newer than this agent.
			const path = checkUpgradePath(manifest.version, opts.currentVersion, "0.0.0");
			if (!path.ok) {
				throw violation(`Refusing to install ${manifest.version} over ${opts.currentVersion}.`);
			}
			const got = await opts.download(op.grantId, "artifact", join(work, "artifact.tar.gz"), {
				maxBytes: artifact.size,
				signal,
			});
			if (got.bytes !== artifact.size || got.sha256 !== artifact.sha256) {
				throw new AppError(
					"BAD_REQUEST",
					"The downloaded agent package does not match the size and SHA-256 in the signed release, so it was discarded.",
				);
			}
			const staged = join(opts.dir, "staged");
			await rm(staged, { recursive: true, force: true });
			await rename(work, staged);
			handedOver = true;
			await writeFileAtomic(
				pending,
				`${JSON.stringify({
					schema: 1,
					version: manifest.version,
					previousVersion: opts.currentVersion,
					stagedAt: now().toISOString(),
				})}\n`,
				0o600,
			);
			log.info({ version: manifest.version }, "agent update staged; the swap unit takes over");
			return { status: "staged", version: manifest.version };
		} finally {
			if (!handedOver) await rm(work, { recursive: true, force: true });
		}
	};
}
