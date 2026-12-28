import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError } from "@wcws/shared";
import { z } from "zod";
import { assertSafeUrlSyntax, type OutboundFetch, outboundFetch } from "../../safe-fetch";
import { decodeJwt, type Jwk, JwkSchema, JwtError, verifyJwtSignature } from "./jwt";

/**
 * A small OpenID Connect relying party: discovery, the authorization-code flow with PKCE (S256), and ID token
 * validation against the issuer's JWKS. Every request to the provider goes through the SSRF-guarded outbound client.
 */

const DISCOVERY_TTL_MS = 10 * 60_000;
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_REFETCH_MIN_MS = 30_000;
const CLOCK_SKEW_SEC = 60;
const HTTP_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_GROUPS = 200;
const MAX_GROUP_LENGTH = 256;

export type OutboundPolicy = {
	/** The organization opted in to providers on loopback or the LAN (self-hosted Keycloak, Authentik, ...). */
	allowPrivate: boolean;
	fetcher?: OutboundFetch;
};

const Url = z.string().url();
const MetadataSchema = z.object({
	issuer: z.string(),
	authorization_endpoint: Url,
	token_endpoint: Url,
	jwks_uri: Url,
	token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
	code_challenge_methods_supported: z.array(z.string()).optional(),
	id_token_signing_alg_values_supported: z.array(z.string()).optional(),
});
export type OidcMetadata = z.infer<typeof MetadataSchema>;

const fail = (message: string): AppError => new AppError("BAD_REQUEST", message);

async function getJson(url: URL, policy: OutboundPolicy): Promise<unknown> {
	assertSafeUrlSyntax(url, { allowPrivate: policy.allowPrivate, allowHttp: policy.allowPrivate });
	const res = await (policy.fetcher ?? outboundFetch)({
		url,
		method: "GET",
		timeoutMs: HTTP_TIMEOUT_MS,
		maxBytes: MAX_BODY_BYTES,
		allowPrivate: policy.allowPrivate,
	});
	if (res.status < 200 || res.status >= 300) {
		throw fail(`The identity provider answered with HTTP ${res.status} for ${url.pathname}.`);
	}
	try {
		return JSON.parse(res.body);
	} catch {
		throw fail(`The identity provider did not return JSON for ${url.pathname}.`);
	}
}

const discoveryCache = new Map<string, { at: number; meta: OidcMetadata }>();

/** Drop cached discovery documents and key sets. Tests use it to isolate cases; nothing in production needs it. */
export function clearOidcCaches(): void {
	discoveryCache.clear();
	jwksCache.clear();
}

/**
 * Read the issuer's discovery document. The `issuer` it states has to be exactly the configured one (an
 * attacker-controlled document cannot claim to speak for another issuer), the endpoints have to be https (http only
 * with the private-network opt-in), and the provider has to support PKCE S256 when it says what it supports.
 */
export async function discover(
	issuer: string,
	policy: OutboundPolicy,
	options: { now?: number; fresh?: boolean } = {},
): Promise<OidcMetadata> {
	const now = options.now ?? Date.now();
	const key = `${policy.allowPrivate ? "p" : "q"}|${issuer}`;
	const cached = discoveryCache.get(key);
	if (cached && !options.fresh && now - cached.at < DISCOVERY_TTL_MS) return cached.meta;
	const base = issuer.endsWith("/") ? issuer : `${issuer}/`;
	const raw = await getJson(new URL(".well-known/openid-configuration", base), policy);
	const parsed = MetadataSchema.safeParse(raw);
	if (!parsed.success) throw fail("The discovery document is missing required fields.");
	const meta = parsed.data;
	if (meta.issuer !== issuer) {
		throw fail("The discovery document names a different issuer than the one configured.");
	}
	if (
		meta.code_challenge_methods_supported &&
		!meta.code_challenge_methods_supported.includes("S256")
	) {
		throw fail("The identity provider does not support PKCE with S256.");
	}
	for (const [name, value] of [
		["authorization_endpoint", meta.authorization_endpoint],
		["token_endpoint", meta.token_endpoint],
		["jwks_uri", meta.jwks_uri],
	] as const) {
		const url = new URL(value);
		// Only web URLs: a `javascript:` or `data:` authorization endpoint would run in the browser at the redirect.
		const schemeOk = url.protocol === "https:" || (url.protocol === "http:" && policy.allowPrivate);
		if (!schemeOk) throw fail(`${name} must be an https URL.`);
		if (url.username || url.password || url.hash)
			throw fail(`${name} must not carry credentials or a fragment.`);
		if (name !== "authorization_endpoint") {
			assertSafeUrlSyntax(url, {
				allowPrivate: policy.allowPrivate,
				allowHttp: policy.allowPrivate,
			});
		}
	}
	discoveryCache.set(key, { at: now, meta });
	return meta;
}

/* ------------------------------------------------------------------ keys */

const JwksSchema = z.object({ keys: z.array(JwkSchema).max(64) });
const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();

async function loadKeys(
	jwksUri: string,
	policy: OutboundPolicy,
	force: boolean,
	now: number,
): Promise<Jwk[]> {
	const cached = jwksCache.get(jwksUri);
	if (cached && !force && now - cached.at < JWKS_TTL_MS) return cached.keys;
	// A token with an unknown key id could be a rotation or an attempt to make us fetch in a loop: refetch at most once
	// per cooldown either way.
	if (cached && force && now - cached.at < JWKS_REFETCH_MIN_MS) return cached.keys;
	const parsed = JwksSchema.safeParse(await getJson(new URL(jwksUri), policy));
	if (!parsed.success) throw fail("The identity provider's key set is not valid.");
	jwksCache.set(jwksUri, { at: now, keys: parsed.data.keys });
	return parsed.data.keys;
}

/* ------------------------------------------------------------------ authorization request */

export const base64urlRandom = (bytes: number): string => randomBytes(bytes).toString("base64url");
const sha256Base64url = (value: string): string =>
	createHash("sha256").update(value).digest("base64url");
export const sha256HexOf = (value: string): string =>
	createHash("sha256").update(value).digest("hex");

/** Equal in constant time (hashes first, so lengths do not leak either). */
export function safeEqual(a: string, b: string): boolean {
	return timingSafeEqual(
		createHash("sha256").update(a).digest(),
		createHash("sha256").update(b).digest(),
	);
}

export function buildAuthorizationUrl(
	meta: Pick<OidcMetadata, "authorization_endpoint">,
	input: {
		clientId: string;
		redirectUri: string;
		scopes: readonly string[];
		state: string;
		nonce: string;
		codeVerifier: string;
	},
): URL {
	const url = new URL(meta.authorization_endpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", input.clientId);
	url.searchParams.set("redirect_uri", input.redirectUri);
	url.searchParams.set("scope", input.scopes.join(" "));
	url.searchParams.set("state", input.state);
	url.searchParams.set("nonce", input.nonce);
	url.searchParams.set("code_challenge", sha256Base64url(input.codeVerifier));
	url.searchParams.set("code_challenge_method", "S256");
	return url;
}

/* ------------------------------------------------------------------ token exchange */

const TokenResponseSchema = z.object({
	id_token: z.string().min(1),
	token_type: z.string().optional(),
});

/**
 * Redeem the authorization code. The client secret is sent only to the token endpoint, and only when that endpoint is on
 * the host the secret was approved for (`approvedHost`, pinned when an admin saved the provider).
 */
export async function exchangeCode(
	meta: Pick<OidcMetadata, "token_endpoint" | "token_endpoint_auth_methods_supported">,
	input: {
		clientId: string;
		clientSecret: string;
		approvedHost: string;
		code: string;
		redirectUri: string;
		codeVerifier: string;
	},
	policy: OutboundPolicy,
): Promise<string> {
	const url = new URL(meta.token_endpoint);
	if (url.host !== input.approvedHost) {
		throw new AppError(
			"POLICY_VIOLATION",
			"The identity provider's token endpoint moved to another host. An admin has to review and save the provider again.",
		);
	}
	assertSafeUrlSyntax(url, { allowPrivate: policy.allowPrivate, allowHttp: policy.allowPrivate });
	const methods = meta.token_endpoint_auth_methods_supported;
	const basic = methods === undefined || methods.includes("client_secret_basic");
	if (!basic && !methods?.includes("client_secret_post")) {
		throw fail("The identity provider supports no client authentication method we can use.");
	}
	const form = new URLSearchParams({
		grant_type: "authorization_code",
		code: input.code,
		redirect_uri: input.redirectUri,
		code_verifier: input.codeVerifier,
	});
	const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
	if (basic) {
		const credentials = `${encodeURIComponent(input.clientId)}:${encodeURIComponent(input.clientSecret)}`;
		headers.authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
	} else {
		form.set("client_id", input.clientId);
		form.set("client_secret", input.clientSecret);
	}
	const res = await (policy.fetcher ?? outboundFetch)({
		url,
		method: "POST",
		headers,
		body: form.toString(),
		timeoutMs: HTTP_TIMEOUT_MS,
		maxBytes: MAX_BODY_BYTES,
		allowPrivate: policy.allowPrivate,
	});
	if (res.status < 200 || res.status >= 300) {
		throw fail(`The identity provider refused the authorization code (HTTP ${res.status}).`);
	}
	let json: unknown;
	try {
		json = JSON.parse(res.body);
	} catch {
		throw fail("The identity provider's token response is not JSON.");
	}
	const parsed = TokenResponseSchema.safeParse(json);
	if (!parsed.success) throw fail("The identity provider's token response has no ID token.");
	return parsed.data.id_token;
}

/* ------------------------------------------------------------------ ID token */

export type IdTokenClaims = {
	subject: string;
	email: string | null;
	emailVerified: boolean;
	name: string | null;
	groups: string[];
	payload: Record<string, unknown>;
};

const stringOrNull = (v: unknown): string | null =>
	typeof v === "string" && v.length > 0 ? v : null;

function groupsOf(payload: Record<string, unknown>, claim: string): string[] {
	const raw = payload[claim];
	const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
	return list
		.filter(
			(g): g is string => typeof g === "string" && g.length > 0 && g.length <= MAX_GROUP_LENGTH,
		)
		.slice(0, MAX_GROUPS);
}

const numeric = (v: unknown): number | null =>
	typeof v === "number" && Number.isFinite(v) ? v : null;

/**
 * Check an ID token the way the OpenID Connect core spec asks, and stricter where it is optional: signature against the
 * issuer's JWKS (asymmetric algorithms only), `iss` equal to the configured issuer, `aud` containing our client id (and
 * `azp` equal to it when there are several audiences), `exp`, `nbf` and `iat` within a minute of skew, and the nonce of
 * this very login. Any failure throws a JwtError whose message is safe to log (never the token).
 */
export async function verifyIdToken(
	idToken: string,
	meta: Pick<OidcMetadata, "jwks_uri">,
	expected: { issuer: string; clientId: string; nonce: string; groupsClaim: string },
	policy: OutboundPolicy,
	nowMs = Date.now(),
): Promise<IdTokenClaims> {
	const jwt = decodeJwt(idToken);
	let keys = await loadKeys(meta.jwks_uri, policy, false, nowMs);
	try {
		verifyJwtSignature(jwt, keys);
	} catch (err) {
		// A key rotation shows up as a key we do not have yet: refresh once (rate limited) and try again. A token that
		// fails for any other reason (wrong algorithm, critical headers) never makes us fetch.
		if (!(err instanceof JwtError) || !err.keyRelated) throw err;
		keys = await loadKeys(meta.jwks_uri, policy, true, nowMs);
		verifyJwtSignature(jwt, keys);
	}
	const p = jwt.payload;
	const now = Math.floor(nowMs / 1000);
	if (p.iss !== expected.issuer) throw new JwtError("The token was issued by a different issuer.");
	const audience = Array.isArray(p.aud) ? p.aud : [p.aud];
	if (!audience.includes(expected.clientId))
		throw new JwtError("The token is not meant for this client.");
	if (audience.length > 1 && p.azp !== expected.clientId) {
		throw new JwtError("The token has several audiences and was not authorized for this client.");
	}
	const exp = numeric(p.exp);
	if (exp === null || exp + CLOCK_SKEW_SEC <= now) throw new JwtError("The token has expired.");
	const nbf = numeric(p.nbf);
	if (nbf !== null && nbf - CLOCK_SKEW_SEC > now) throw new JwtError("The token is not valid yet.");
	const iat = numeric(p.iat);
	if (iat !== null && iat - CLOCK_SKEW_SEC > now)
		throw new JwtError("The token was issued in the future.");
	if (typeof p.nonce !== "string" || !safeEqual(p.nonce, expected.nonce)) {
		throw new JwtError("The token nonce does not match this sign-in.");
	}
	const subject = stringOrNull(p.sub);
	if (!subject || subject.length > 255) throw new JwtError("The token has no usable subject.");
	return {
		subject,
		email: stringOrNull(p.email),
		// Only a real boolean counts. A string "false" is truthy in careless code, so it is never interpreted.
		emailVerified: p.email_verified === true,
		name: stringOrNull(p.name),
		groups: groupsOf(p, expected.groupsClaim),
		payload: p,
	};
}

/* ------------------------------------------------------------------ diagnostics */

export type ProviderInspection = {
	meta: OidcMetadata;
	/** Keys in the provider's key set that can verify an ID token (RSA or EC, not restricted to encryption). */
	signingKeys: number;
};

/**
 * What the admin's "Test" button runs: a fresh discovery (issuer, endpoints, PKCE) and a fresh key set. It sends no
 * credentials anywhere, so a provider that is misconfigured or hostile learns nothing from it.
 */
export async function inspectProvider(
	issuer: string,
	policy: OutboundPolicy,
): Promise<ProviderInspection> {
	const meta = await discover(issuer, policy, { fresh: true });
	jwksCache.delete(meta.jwks_uri);
	const keys = await loadKeys(meta.jwks_uri, policy, false, Date.now());
	const signingKeys = keys.filter(
		(k) => (k.use === undefined || k.use === "sig") && (k.kty === "RSA" || k.kty === "EC"),
	).length;
	if (signingKeys === 0)
		throw fail("The identity provider's key set has no signing key we can use.");
	return { meta, signingKeys };
}
