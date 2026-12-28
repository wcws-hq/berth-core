import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { AppError } from "@wcws/shared";
import { Decrypter, Encrypter } from "age-encryption";

/** Encrypt a byte stream to an age recipient (`age1...`) without buffering it. */
export async function encryptStream(plain: Readable, recipient: string): Promise<Readable> {
	const encrypter = new Encrypter();
	try {
		encrypter.addRecipient(recipient);
	} catch {
		throw new AppError("BAD_REQUEST", "The age recipient is not valid.");
	}
	const encrypted = await encrypter.encrypt(Readable.toWeb(plain) as ReadableStream<Uint8Array>);
	return Readable.fromWeb(encrypted as WebReadableStream<Uint8Array>);
}

/**
 * Decrypt an age stream with an identity (`AGE-SECRET-KEY-1...`). The header is checked
 * before this resolves, so a wrong identity fails here and never yields plaintext.
 */
export async function decryptStream(cipher: Readable, identity: string): Promise<Readable> {
	const decrypter = new Decrypter();
	try {
		decrypter.addIdentity(identity);
	} catch {
		throw new AppError("BAD_REQUEST", "The age identity is not valid.");
	}
	try {
		const decrypted = await decrypter.decrypt(Readable.toWeb(cipher) as ReadableStream<Uint8Array>);
		return Readable.fromWeb(decrypted as WebReadableStream<Uint8Array>);
	} catch (e) {
		cipher.destroy();
		const reason = e instanceof Error ? e.message : "unknown error";
		throw new AppError(
			"BAD_REQUEST",
			`The backup could not be decrypted (wrong key or damaged object): ${reason}`,
		);
	}
}
