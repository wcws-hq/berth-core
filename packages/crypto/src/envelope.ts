import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PREFIX = "wenv1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class CryptoError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CryptoError";
	}
}

type KeyFile = { current: number; keys: Record<string, string> };

const b64 = (b: Buffer) => b.toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url");

function seal(key: Buffer, plaintext: Buffer, aad: Buffer): { iv: Buffer; out: Buffer } {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(aad);
	const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return { iv, out: Buffer.concat([ct, cipher.getAuthTag()]) };
}

function open(key: Buffer, iv: Buffer, sealed: Buffer, aad: Buffer): Buffer {
	if (sealed.length < TAG_BYTES) throw new CryptoError("ciphertext too short");
	const decipher = createDecipheriv("aes-256-gcm", key, iv);
	decipher.setAAD(aad);
	decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
	try {
		return Buffer.concat([
			decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		throw new CryptoError("decryption failed");
	}
}

/**
 * Envelope encryption. Each value gets a fresh data key (DEK); the DEK is wrapped
 * by a versioned master key (KEK). The `context` is authenticated data for both
 * layers, so a ciphertext cannot be replayed into another row or column.
 * Decryption failures always throw; there is no fail-open path.
 */
export class Keyring {
	readonly currentVersion: number;
	private readonly keys: ReadonlyMap<number, Buffer>;

	constructor(keys: ReadonlyMap<number, Buffer>, currentVersion: number) {
		for (const k of keys.values()) {
			if (k.length !== KEY_BYTES) throw new CryptoError("master keys must be 32 bytes");
		}
		if (!keys.has(currentVersion)) throw new CryptoError("current key version missing");
		this.keys = keys;
		this.currentVersion = currentVersion;
	}

	encrypt(plaintext: string, context: string): string {
		const kek = this.keys.get(this.currentVersion);
		if (!kek) throw new CryptoError("current key missing");
		const aad = Buffer.from(context, "utf8");
		const dek = randomBytes(KEY_BYTES);
		const wrapped = seal(kek, dek, aad);
		const data = seal(dek, Buffer.from(plaintext, "utf8"), aad);
		dek.fill(0);
		return [
			PREFIX,
			this.currentVersion,
			b64(Buffer.concat([wrapped.iv, wrapped.out])),
			b64(data.iv),
			b64(data.out),
		].join(".");
	}

	decrypt(envelope: string, context: string): string {
		const { version, wrapped, iv, sealed } = parse(envelope);
		const kek = this.keys.get(version);
		if (!kek) throw new CryptoError(`master key version ${version} is not available`);
		const aad = Buffer.from(context, "utf8");
		const dek = open(kek, wrapped.subarray(0, IV_BYTES), wrapped.subarray(IV_BYTES), aad);
		try {
			return open(dek, iv, sealed, aad).toString("utf8");
		} finally {
			dek.fill(0);
		}
	}

	needsRewrap(envelope: string): boolean {
		return parse(envelope).version !== this.currentVersion;
	}

	/** Re-encrypt under the current master key (key rotation). */
	rewrap(envelope: string, context: string): string {
		return this.encrypt(this.decrypt(envelope, context), context);
	}

	/**
	 * A key for one purpose, derived (HKDF-SHA256) from a master key version, so the master key itself is never used
	 * for anything but wrapping. Not stored anywhere: it exists only while the master key does. Throws for a version
	 * this keyring does not have.
	 */
	deriveKey(purpose: string, version: number = this.currentVersion): Buffer {
		const master = this.keys.get(version);
		if (!master) throw new CryptoError(`master key version ${version} is not available`);
		return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), `wcws:${purpose}`, KEY_BYTES));
	}
}

function parse(envelope: string) {
	const parts = envelope.split(".");
	if (parts.length !== 5 || parts[0] !== PREFIX) throw new CryptoError("not an envelope");
	const version = Number(parts[1]);
	if (!Number.isInteger(version) || version < 1) throw new CryptoError("bad key version");
	return {
		version,
		wrapped: unb64(parts[2] ?? ""),
		iv: unb64(parts[3] ?? ""),
		sealed: unb64(parts[4] ?? ""),
	};
}

export function isEnvelope(value: string): boolean {
	return value.startsWith(`${PREFIX}.`);
}

function readKeyFile(path: string): KeyFile {
	const raw = JSON.parse(readFileSync(path, "utf8")) as KeyFile;
	if (typeof raw.current !== "number" || typeof raw.keys !== "object") {
		throw new CryptoError("malformed key file");
	}
	return raw;
}

function toKeyring(file: KeyFile): Keyring {
	const map = new Map<number, Buffer>();
	for (const [v, k] of Object.entries(file.keys)) map.set(Number(v), Buffer.from(k, "base64"));
	return new Keyring(map, file.current);
}

function writeKeyFile(path: string, file: KeyFile): void {
	writeFileSync(path, JSON.stringify(file), { mode: 0o600 });
	chmodSync(path, 0o600);
}

export type KeyringSource = {
	/** Directory holding `master.keys.json` (created 0700, file 0600). */
	dir: string;
	/** Optional base64 32-byte key from the environment; used as version 1, never written to disk. */
	envKey?: string;
};

/** Load the keyring, creating the first key on first run. */
export function loadKeyring(src: KeyringSource): Keyring {
	if (src.envKey) {
		const key = Buffer.from(src.envKey, "base64");
		return new Keyring(new Map([[1, key]]), 1);
	}
	mkdirSync(src.dir, { recursive: true, mode: 0o700 });
	const path = join(src.dir, "master.keys.json");
	if (!existsSync(path)) {
		writeKeyFile(path, { current: 1, keys: { "1": randomBytes(KEY_BYTES).toString("base64") } });
	}
	return toKeyring(readKeyFile(path));
}

/** Add a new master key version and make it current. Old versions stay for decryption. */
export function rotateKeyring(dir: string): Keyring {
	const path = join(dir, "master.keys.json");
	const file = readKeyFile(path);
	const next = file.current + 1;
	file.keys[String(next)] = randomBytes(KEY_BYTES).toString("base64");
	file.current = next;
	writeKeyFile(path, file);
	return toKeyring(file);
}
