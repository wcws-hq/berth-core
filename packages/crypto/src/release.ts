import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	RELEASE_MANIFEST_MAX_BYTES,
	RELEASE_SCHEMA_VERSION,
	RELEASE_SIGNATURE_MAX_BYTES,
	type ReleaseChannel,
	type ReleaseManifest,
	ReleaseManifestSchema,
} from "@wcws/shared";

export type ReleaseFailure =
	| "no_keys"
	| "oversize"
	| "bad_signature"
	| "malformed"
	| "unsupported_schema"
	| "expired"
	| "wrong_channel";

/** Thrown for anything that makes a manifest untrustworthy. `reason` is for tests and logs; `message` is safe to show. */
export class ReleaseVerificationError extends Error {
	constructor(
		readonly reason: ReleaseFailure,
		message: string,
	) {
		super(message);
		this.name = "ReleaseVerificationError";
	}
}

const PEM_BLOCK = /-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----/g;
const ED25519_SIGNATURE_BYTES = 64;

/**
 * Every public key in `pem` (one or several concatenated blocks; comments and blank lines are ignored). A block that
 * is not an Ed25519 key is an error, not a skipped entry, so a mistyped pin cannot silently shrink the trusted set.
 */
export function parsePublicKeys(pem: string): KeyObject[] {
	const blocks = pem.match(PEM_BLOCK) ?? [];
	return blocks.map((block) => {
		let key: KeyObject;
		try {
			key = createPublicKey(block);
		} catch {
			throw new ReleaseVerificationError("no_keys", "A pinned release key could not be read.");
		}
		if (key.asymmetricKeyType !== "ed25519") {
			throw new ReleaseVerificationError("no_keys", "A pinned release key is not an Ed25519 key.");
		}
		return key;
	});
}

/** `release.json.sig`: base64 of the 64-byte Ed25519 signature, optionally followed by a newline. */
export function decodeSignature(text: string): Buffer {
	if (Buffer.byteLength(text) > RELEASE_SIGNATURE_MAX_BYTES) {
		throw new ReleaseVerificationError("oversize", "The release signature file is too large.");
	}
	const trimmed = text.trim();
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
		throw new ReleaseVerificationError("bad_signature", "The release signature is not base64.");
	}
	const raw = Buffer.from(trimmed, "base64");
	if (raw.length !== ED25519_SIGNATURE_BYTES) {
		throw new ReleaseVerificationError(
			"bad_signature",
			"The release signature has the wrong length.",
		);
	}
	return raw;
}

export type VerifyReleaseInput = {
	/** The exact bytes that were downloaded. They are verified before they are parsed. */
	manifest: Uint8Array;
	/** Contents of `release.json.sig`. */
	signature: string;
	/** PEM text of the pinned keys (build-time pin first, then the operator's extra key file); any may verify. */
	keys: readonly string[];
	now: Date;
	/** When set, the manifest must be for this channel. */
	channel?: ReleaseChannel;
};

/**
 * The only way a manifest becomes trusted: size cap, Ed25519 signature over the raw bytes against a pinned key,
 * then schema, product, expiry and channel. Throws `ReleaseVerificationError`; never returns unverified data.
 * Downgrade policy is a separate question (`checkUpgradePath`), because it depends on what is installed.
 */
export function verifyReleaseManifest(input: VerifyReleaseInput): ReleaseManifest {
	const { manifest: bytes } = input;
	if (bytes.byteLength > RELEASE_MANIFEST_MAX_BYTES) {
		throw new ReleaseVerificationError("oversize", "The release manifest is too large.");
	}
	const keys = input.keys.flatMap(parsePublicKeys);
	if (keys.length === 0) {
		throw new ReleaseVerificationError(
			"no_keys",
			"No release key is pinned in this installation, so no update can be verified.",
		);
	}
	const signature = decodeSignature(input.signature);
	if (!keys.some((key) => verify(null, bytes, key, signature))) {
		throw new ReleaseVerificationError(
			"bad_signature",
			"The release manifest signature does not match any pinned release key.",
		);
	}
	let json: unknown;
	try {
		json = JSON.parse(Buffer.from(bytes).toString("utf8"));
	} catch {
		throw new ReleaseVerificationError("malformed", "The release manifest is not valid JSON.");
	}
	if (
		typeof json === "object" &&
		json !== null &&
		"schema" in json &&
		json.schema !== RELEASE_SCHEMA_VERSION
	) {
		throw new ReleaseVerificationError(
			"unsupported_schema",
			"This release manifest uses a format this installation does not understand. Update the installer first.",
		);
	}
	const parsed = ReleaseManifestSchema.safeParse(json);
	if (!parsed.success) {
		throw new ReleaseVerificationError("malformed", "The release manifest is not valid.");
	}
	const manifest = parsed.data;
	if (manifest.expiresAt !== undefined && Date.parse(manifest.expiresAt) <= input.now.getTime()) {
		throw new ReleaseVerificationError("expired", "The release manifest has expired.");
	}
	if (input.channel !== undefined && manifest.channel !== input.channel) {
		throw new ReleaseVerificationError(
			"wrong_channel",
			`The manifest is for the ${manifest.channel} channel, not ${input.channel}.`,
		);
	}
	return manifest;
}

/**
 * PEM text of every pinned release key: the build-time pin first (`file`), then each `*.pem` in `extraDir`, the
 * operator's own keys (a rotation overlap, or a fork's key). A missing file or directory contributes nothing;
 * whether any key remains is `verifyReleaseManifest`'s decision, so "no key pinned" is an error there, not here.
 */
export async function readPinnedKeyTexts(file: string, extraDir?: string): Promise<string[]> {
	const texts: string[] = [];
	const read = async (path: string): Promise<void> => {
		try {
			texts.push(await readFile(path, "utf8"));
		} catch (e) {
			if (!(typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT")) throw e;
		}
	};
	await read(file);
	if (extraDir) {
		let names: string[] = [];
		try {
			names = (await readdir(extraDir)).filter((n) => n.endsWith(".pem")).sort();
		} catch (e) {
			if (!(typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT")) throw e;
		}
		for (const name of names) await read(join(extraDir, name));
	}
	return texts;
}
