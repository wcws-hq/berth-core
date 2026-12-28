import { createHmac } from "node:crypto";
import { safeEqual } from "@wcws/crypto";

const hmacHex = (secret: string, body: Uint8Array): string =>
	createHmac("sha256", secret).update(body).digest("hex");

/** Compare a `sha256=<hex>` (or bare hex) header against the HMAC of the exact bytes received. */
function signatureMatches(
	header: string | null,
	secret: string,
	body: Uint8Array,
	prefixed: boolean,
): boolean {
	if (!header) return false;
	let given = header.trim();
	if (prefixed) {
		if (!given.startsWith("sha256=")) return false;
		given = given.slice("sha256=".length);
	}
	return safeEqual(given.toLowerCase(), hmacHex(secret, body));
}

/**
 * Authenticity of one delivery, decided before the body is parsed. Every comparison is constant
 * time. A missing header is a failure, never a pass.
 */
export function verifyDelivery(
	kind: string,
	secret: string,
	headers: Headers,
	body: Uint8Array,
): boolean {
	switch (kind) {
		case "github":
			return signatureMatches(headers.get("x-hub-signature-256"), secret, body, true);
		case "gitea":
			return (
				signatureMatches(headers.get("x-gitea-signature"), secret, body, false) ||
				signatureMatches(headers.get("x-hub-signature-256"), secret, body, true)
			);
		case "gitlab": {
			const token = headers.get("x-gitlab-token");
			return token !== null && safeEqual(token, secret);
		}
		case "bitbucket": {
			const token = headers.get("x-webhook-token");
			return (
				signatureMatches(headers.get("x-hub-signature"), secret, body, true) ||
				(token !== null && safeEqual(token, secret))
			);
		}
		default: {
			const token = headers.get("x-webhook-token");
			return (
				signatureMatches(headers.get("x-hub-signature-256"), secret, body, true) ||
				(token !== null && safeEqual(token, secret))
			);
		}
	}
}
