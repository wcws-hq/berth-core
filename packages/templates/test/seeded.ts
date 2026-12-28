import { createHash } from "node:crypto";

/** Deterministic byte source: sha256(seed, counter), 32 bytes per call. */
export function seededRandom(seed: string): () => Uint8Array {
	let counter = 0;
	return () => new Uint8Array(createHash("sha256").update(`${seed}:${counter++}`).digest());
}
