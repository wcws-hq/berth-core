import { createSign } from "node:crypto";
import { createInstallationToken } from "./client";

export const privateKeyAad = (id: string): string => `github_app.private_key:${id}`;
export const clientSecretAad = (id: string): string => `github_app.client_secret:${id}`;
export const appWebhookSecretAad = (id: string): string => `github_app.webhook_secret:${id}`;

/** GitHub accepts app JWTs for at most ten minutes; the issued-at is set back a minute for clock skew. */
const JWT_BACKDATE_SEC = 60;
const JWT_LIFETIME_SEC = 9 * 60;
/** A cached installation token is replaced this long before GitHub expires it. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const b64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

/** RS256 JWT that authenticates as the app itself (not as an installation). */
export function signAppJwt(
	appId: string,
	privateKeyPem: string,
	nowMs: number = Date.now(),
): string {
	const iat = Math.floor(nowMs / 1000) - JWT_BACKDATE_SEC;
	const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = b64url(
		JSON.stringify({ iat, exp: iat + JWT_BACKDATE_SEC + JWT_LIFETIME_SEC, iss: appId }),
	);
	const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKeyPem);
	return `${header}.${payload}.${b64url(signature)}`;
}

export type InstallationTokenInput = {
	/** Cache key: one entry per git provider. */
	providerId: string;
	appId: string;
	installationId: string;
	privateKeyPem: string;
};

type Cached = { token: string; expiresAtMs: number };

const cache = new Map<string, Cached>();
const inflight = new Map<string, Promise<string>>();

/**
 * A short-lived installation token for cloning and API calls. Tokens live an hour; one is reused until five
 * minutes before expiry, and concurrent callers for the same provider share a single request to GitHub.
 * The token is never logged.
 */
export async function getInstallationToken(
	input: InstallationTokenInput,
	nowMs: number = Date.now(),
): Promise<string> {
	const hit = cache.get(input.providerId);
	if (hit && hit.expiresAtMs - REFRESH_MARGIN_MS > nowMs) return hit.token;
	const pending = inflight.get(input.providerId);
	if (pending) return pending;
	const fetching = (async () => {
		const jwt = signAppJwt(input.appId, input.privateKeyPem, nowMs);
		const issued = await createInstallationToken(jwt, input.installationId);
		cache.set(input.providerId, issued);
		return issued.token;
	})().finally(() => inflight.delete(input.providerId));
	inflight.set(input.providerId, fetching);
	return fetching;
}

/** Drop the cached token of a provider that was removed. */
export function forgetInstallationToken(providerId: string): void {
	cache.delete(providerId);
}

/** Tests start from an empty cache. */
export function clearInstallationTokens(): void {
	cache.clear();
	inflight.clear();
}
