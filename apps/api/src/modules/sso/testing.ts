import { createHash, createHmac, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local OpenID Connect provider for tests: discovery, a key set, a token endpoint that checks PKCE and the client
 * secret, and a way to mint ID tokens with any claims and any (including broken) signature. Plain http on loopback, so a
 * test has to opt the organization in to private providers first, like a self-hosted Keycloak.
 */

export type MintOptions = {
	alg?: "RS256" | "ES256" | "none" | "HS256";
	/** Key id in the header; defaults to the key of the algorithm. `null` leaves it out. */
	kid?: string | null;
	/** Sign with the wrong key (an unknown one) to produce a bad signature. */
	forgeSignature?: boolean;
	extraHeader?: Record<string, unknown>;
};

export type TokenClaims = {
	iss?: string;
	sub?: string;
	aud?: string | string[];
	exp?: number;
	iat?: number;
	nbf?: number;
	nonce?: string;
	azp?: string;
	email?: string;
	email_verified?: unknown;
	name?: string;
	groups?: unknown;
} & Record<string, unknown>;

type RecordedRequest = { path: string; headers: IncomingMessage["headers"]; body: string };

const b64 = (input: Buffer | string): string => Buffer.from(input).toString("base64url");

export type FakeOidc = {
	issuer: string;
	host: string;
	clientId: string;
	clientSecret: string;
	requests: RecordedRequest[];
	/** The document discovery returns; change a field to simulate a hostile or moved provider. */
	metadata: Record<string, unknown>;
	/** Swap the key set for new keys (a rotation). */
	rotateKeys(): void;
	/** An ID token for the authorization request in `authorizationUrl`, signed as `options` says. */
	idToken(authorizationUrl: string, claims?: TokenClaims, options?: MintOptions): string;
	/** A code the token endpoint will redeem for `idToken` (once). The PKCE challenge of the request is attached to it. */
	codeFor(authorizationUrl: string, idToken: string): string;
	/** Mint and register in one go: the callback's `code`. */
	approve(authorizationUrl: string, claims?: TokenClaims, options?: MintOptions): string;
	close(): Promise<void>;
};

type Keys = {
	rsa: KeyObject;
	rsaPublic: KeyObject;
	ec: KeyObject;
	ecPublic: KeyObject;
	version: number;
};

function makeKeys(version: number): Keys {
	const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return {
		rsa: rsa.privateKey,
		rsaPublic: rsa.publicKey,
		ec: ec.privateKey,
		ecPublic: ec.publicKey,
		version,
	};
}

export async function startFakeOidc(
	options: { clientId?: string; clientSecret?: string; tokenPath?: string } = {},
): Promise<FakeOidc> {
	const clientId = options.clientId ?? "wcws-test-client";
	const clientSecret = options.clientSecret ?? "super-secret-client-value";
	let keys = makeKeys(1);
	const codes = new Map<string, { idToken: string; challenge: string }>();
	const requests: RecordedRequest[] = [];

	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			const url = new URL(req.url ?? "/", "http://placeholder");
			requests.push({ path: url.pathname, headers: req.headers, body });
			const json = (status: number, value: unknown) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(JSON.stringify(value));
			};
			if (url.pathname === "/.well-known/openid-configuration") return json(200, fake.metadata);
			if (url.pathname === "/jwks") {
				return json(200, {
					keys: [
						{
							...keys.rsaPublic.export({ format: "jwk" }),
							kid: `rsa-${keys.version}`,
							use: "sig",
							alg: "RS256",
						},
						{
							...keys.ecPublic.export({ format: "jwk" }),
							kid: `ec-${keys.version}`,
							use: "sig",
							alg: "ES256",
						},
					],
				});
			}
			if (url.pathname === (options.tokenPath ?? "/token") && req.method === "POST") {
				const form = new URLSearchParams(body);
				const basic = req.headers.authorization?.startsWith("Basic ")
					? Buffer.from(req.headers.authorization.slice(6), "base64").toString("utf8")
					: null;
				const presented = basic
					? decodeURIComponent(basic.slice(basic.indexOf(":") + 1))
					: (form.get("client_secret") ?? "");
				if (presented !== clientSecret) return json(401, { error: "invalid_client" });
				const entry = codes.get(form.get("code") ?? "");
				const verifier = form.get("code_verifier") ?? "";
				if (
					!entry ||
					createHash("sha256").update(verifier).digest("base64url") !== entry.challenge
				) {
					return json(400, { error: "invalid_grant" });
				}
				codes.delete(form.get("code") ?? "");
				return json(200, { id_token: entry.idToken, token_type: "Bearer", access_token: "unused" });
			}
			return json(404, { error: "not_found" });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	const host = `127.0.0.1:${port}`;
	const issuer = `http://${host}`;

	const mint = (
		authorizationUrl: string,
		claims: TokenClaims,
		mintOptions: MintOptions,
	): string => {
		const params = new URL(authorizationUrl).searchParams;
		const now = Math.floor(Date.now() / 1000);
		const payload: TokenClaims = {
			iss: issuer,
			sub: "subject-1",
			aud: clientId,
			iat: now,
			exp: now + 300,
			nonce: params.get("nonce") ?? "",
			email: "person@corp.example",
			email_verified: true,
			name: "Pat Person",
			...claims,
		};
		const alg = mintOptions.alg ?? "RS256";
		const defaultKid = alg === "ES256" ? `ec-${keys.version}` : `rsa-${keys.version}`;
		const kid = mintOptions.kid === undefined ? defaultKid : mintOptions.kid;
		const header = {
			alg,
			typ: "JWT",
			...(kid === null ? {} : { kid }),
			...mintOptions.extraHeader,
		};
		const signingInput = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(payload))}`;
		let signature: Buffer;
		if (alg === "none") {
			signature = Buffer.alloc(0);
		} else if (alg === "HS256") {
			// The classic confusion attack: the public key of the provider used as an HMAC secret.
			const secret = keys.rsaPublic.export({ format: "pem", type: "spki" });
			signature = createHmac("sha256", secret).update(signingInput).digest();
		} else {
			const key = mintOptions.forgeSignature
				? (alg === "ES256"
						? generateKeyPairSync("ec", { namedCurve: "P-256" })
						: generateKeyPairSync("rsa", { modulusLength: 2048 })
					).privateKey
				: alg === "ES256"
					? keys.ec
					: keys.rsa;
			signature =
				alg === "ES256"
					? sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" })
					: sign("sha256", Buffer.from(signingInput), key);
		}
		return `${signingInput}.${b64(signature)}`;
	};

	const codeFor = (authorizationUrl: string, idToken: string): string => {
		const code = `code-${codes.size + 1}-${Math.random().toString(36).slice(2)}`;
		codes.set(code, {
			idToken,
			challenge: new URL(authorizationUrl).searchParams.get("code_challenge") ?? "",
		});
		return code;
	};

	const fake: FakeOidc = {
		issuer,
		host,
		clientId,
		clientSecret,
		requests,
		metadata: {
			issuer,
			authorization_endpoint: `${issuer}/authorize`,
			token_endpoint: `${issuer}${options.tokenPath ?? "/token"}`,
			jwks_uri: `${issuer}/jwks`,
			token_endpoint_auth_methods_supported: ["client_secret_basic"],
			code_challenge_methods_supported: ["S256"],
			id_token_signing_alg_values_supported: ["RS256", "ES256"],
		},
		rotateKeys() {
			keys = makeKeys(keys.version + 1);
		},
		idToken: (url, claims = {}, mintOptions = {}) => mint(url, claims, mintOptions),
		codeFor,
		approve: (url, claims = {}, mintOptions = {}) => codeFor(url, mint(url, claims, mintOptions)),
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
	return fake;
}
