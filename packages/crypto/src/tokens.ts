import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalize } from "@wcws/shared";

export function randomToken(bytes = 32): string {
	return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

/** Constant-time string comparison that does not leak length via early exit. */
export function safeEqual(a: string, b: string): boolean {
	const ha = createHash("sha256").update(a).digest();
	const hb = createHash("sha256").update(b).digest();
	return timingSafeEqual(ha, hb);
}

export const GENESIS_HASH = "0".repeat(64);

/** Hash-chain link for tamper-evident audit logs: sha256(prevHash || canonical(entry)). */
export function chainHash(prevHash: string, entry: Record<string, unknown>): string {
	return sha256Hex(`${prevHash}${canonicalize(entry)}`);
}

/**
 * Keyed hash-chain link: HMAC-SHA256 over prevHash || canonical(entry). Without the key nobody can produce or fix
 * a link, unlike `chainHash`, which anyone who can read the entries can recompute.
 */
export function keyedChainHash(
	key: Buffer,
	prevHash: string,
	entry: Record<string, unknown>,
): string {
	return createHmac("sha256", key)
		.update(`${prevHash}${canonicalize(entry)}`)
		.digest("hex");
}
