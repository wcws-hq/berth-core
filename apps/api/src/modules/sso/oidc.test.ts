import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodeJwt, type Jwk, JwtError, verifyJwtSignature } from "./jwt";
import { clearOidcCaches, discover, exchangeCode, inspectProvider, verifyIdToken } from "./oidc";
import { type FakeOidc, startFakeOidc } from "./testing";

const policy = { allowPrivate: true };

const jwkOf = (key: KeyObject, extra: Record<string, unknown> = {}): Jwk => ({
	...key.export({ format: "jwk" }),
	kty: key.asymmetricKeyType === "ec" ? "EC" : "RSA",
	...extra,
});
const AUTH_URL = "http://127.0.0.1/authorize?nonce=the-nonce&code_challenge=abc";

describe("OpenID Connect client", () => {
	let fake: FakeOidc;
	beforeAll(async () => {
		fake = await startFakeOidc();
	});
	afterAll(async () => {
		await fake.close();
	});
	beforeEach(() => {
		clearOidcCaches();
		fake.requests.length = 0;
	});

	const expected = () => ({
		issuer: fake.issuer,
		clientId: fake.clientId,
		nonce: "the-nonce",
		groupsClaim: "groups",
	});
	const verify = (token: string, nowMs = Date.now()) =>
		verifyIdToken(token, { jwks_uri: `${fake.issuer}/jwks` }, expected(), policy, nowMs);

	describe("discovery", () => {
		it("reads the document and checks the issuer exactly", async () => {
			expect((await discover(fake.issuer, policy)).issuer).toBe(fake.issuer);
			await expect(discover(`${fake.issuer}/`, policy, { fresh: true })).rejects.toThrow(
				/different issuer/,
			);
		});

		it("refuses endpoints that are not web URLs, even for a private provider", async () => {
			const original = { ...fake.metadata };
			try {
				for (const bad of [
					"javascript:alert(1)",
					"data:text/html,x",
					"ftp://127.0.0.1/a",
					"http://user:pw@127.0.0.1/a",
				]) {
					fake.metadata.authorization_endpoint = bad;
					await expect(discover(fake.issuer, policy, { fresh: true })).rejects.toThrow();
				}
			} finally {
				Object.assign(fake.metadata, original);
			}
		});

		it("needs https unless the organization allows private providers", async () => {
			await expect(
				discover(fake.issuer, { allowPrivate: false }, { fresh: true }),
			).rejects.toThrow();
		});

		it("refuses a provider that does not support PKCE S256", async () => {
			const original = fake.metadata.code_challenge_methods_supported;
			fake.metadata.code_challenge_methods_supported = ["plain"];
			try {
				await expect(discover(fake.issuer, policy, { fresh: true })).rejects.toThrow(/PKCE/);
			} finally {
				fake.metadata.code_challenge_methods_supported = original;
			}
		});

		it("refuses a document with missing fields", async () => {
			const original = fake.metadata.jwks_uri;
			delete fake.metadata.jwks_uri;
			try {
				await expect(discover(fake.issuer, policy, { fresh: true })).rejects.toThrow(/missing/);
			} finally {
				fake.metadata.jwks_uri = original;
			}
		});

		it("inspects the key set and reports the signing keys", async () => {
			const result = await inspectProvider(fake.issuer, policy);
			expect(result.signingKeys).toBe(2);
		});
	});

	describe("ID token", () => {
		it("accepts a valid RS256 and ES256 token and reads the claims", async () => {
			const claims = await verify(fake.idToken(AUTH_URL, { groups: ["a", "b"], sub: "s-1" }));
			expect(claims).toMatchObject({ subject: "s-1", emailVerified: true, groups: ["a", "b"] });
			expect((await verify(fake.idToken(AUTH_URL, {}, { alg: "ES256" }))).subject).toBe(
				"subject-1",
			);
		});

		it("only trusts a boolean true for email_verified", async () => {
			for (const value of ["true", "TRUE", 1, "yes", null, [], {}]) {
				expect(
					(await verify(fake.idToken(AUTH_URL, { email_verified: value }))).emailVerified,
				).toBe(false);
			}
			expect((await verify(fake.idToken(AUTH_URL, { email_verified: true }))).emailVerified).toBe(
				true,
			);
		});

		it("allows a minute of clock skew and no more", async () => {
			const now = Math.floor(Date.now() / 1000);
			const token = (claims: Record<string, unknown>) => fake.idToken(AUTH_URL, claims);
			await expect(verify(token({ exp: now - 30, iat: now - 400 }))).resolves.toBeDefined();
			await expect(verify(token({ exp: now - 120, iat: now - 400 }))).rejects.toThrow(/expired/);
			await expect(verify(token({ nbf: now + 30 }))).resolves.toBeDefined();
			await expect(verify(token({ nbf: now + 120 }))).rejects.toThrow(/not valid yet/);
			await expect(verify(token({ iat: now + 120, exp: now + 600 }))).rejects.toThrow(/future/);
		});

		it("checks issuer, audience, authorized party and nonce", async () => {
			await expect(verify(fake.idToken(AUTH_URL, { iss: `${fake.issuer}/` }))).rejects.toThrow(
				/different issuer/,
			);
			await expect(verify(fake.idToken(AUTH_URL, { aud: "other" }))).rejects.toThrow(
				/not meant for this client/,
			);
			await expect(verify(fake.idToken(AUTH_URL, { aud: undefined }))).rejects.toThrow(
				/not meant for this client/,
			);
			await expect(
				verify(fake.idToken(AUTH_URL, { aud: [fake.clientId, "other"] })),
			).rejects.toThrow(/several audiences/);
			await expect(
				verify(fake.idToken(AUTH_URL, { aud: [fake.clientId, "other"], azp: fake.clientId })),
			).resolves.toBeDefined();
			await expect(verify(fake.idToken(AUTH_URL, { nonce: "other" }))).rejects.toThrow(/nonce/);
			await expect(verify(fake.idToken(AUTH_URL, { nonce: undefined }))).rejects.toThrow(/nonce/);
			await expect(verify(fake.idToken(AUTH_URL, { sub: undefined }))).rejects.toThrow(/subject/);
			await expect(verify(fake.idToken(AUTH_URL, { sub: "x".repeat(300) }))).rejects.toThrow(
				/subject/,
			);
		});

		it("refuses none, HS256 and every other algorithm outside the asymmetric allowlist", async () => {
			await expect(verify(fake.idToken(AUTH_URL, {}, { alg: "none" }))).rejects.toThrow(JwtError);
			await expect(verify(fake.idToken(AUTH_URL, {}, { alg: "HS256" }))).rejects.toThrow(
				/not accepted/,
			);
			for (const alg of ["HS384", "HS512", "None", "NONE", "", "RS1", "EdDSA", "PS1"]) {
				const parts = fake.idToken(AUTH_URL).split(".");
				const header = Buffer.from(JSON.stringify({ alg, kid: "rsa-1" })).toString("base64url");
				await expect(verify(`${header}.${parts[1]}.${parts[2]}`)).rejects.toThrow(JwtError);
			}
			// None of these fetched the key set a second time (the refresh is only for key problems).
			expect(fake.requests.filter((r) => r.path === "/jwks").length).toBeLessThanOrEqual(1);
		});

		it("refuses tampered payloads, a missing signature and malformed tokens", async () => {
			const parts = fake.idToken(AUTH_URL).split(".");
			const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString()) as Record<
				string,
				unknown
			>;
			const forged = Buffer.from(JSON.stringify({ ...payload, sub: "admin" })).toString(
				"base64url",
			);
			await expect(verify(`${parts[0]}.${forged}.${parts[2]}`)).rejects.toThrow(/signature/);
			await expect(verify(`${parts[0]}.${parts[1]}.`)).rejects.toThrow(JwtError);
			await expect(verify(`${parts[0]}.${parts[1]}`)).rejects.toThrow(JwtError);
			await expect(verify("not a token")).rejects.toThrow(JwtError);
			await expect(verify(`${"a".repeat(20_000)}.b.c`)).rejects.toThrow(/too large/);
			await expect(verify(`${parts[0]}.${parts[1]}.${parts[2]}.extra`)).rejects.toThrow(JwtError);
		});

		it("picks the key by kid and refuses a kid it does not know", async () => {
			await expect(verify(fake.idToken(AUTH_URL, {}, { kid: "ec-1" }))).rejects.toThrow(
				/signature|No key/,
			);
			await expect(verify(fake.idToken(AUTH_URL, {}, { kid: "nope" }))).rejects.toThrow(/No key/);
		});

		it("refuses a token that names no key when several keys of its type exist, and accepts it when exactly one fits", async () => {
			const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
			const jwk = (kid?: string) => jwkOf(rsa.publicKey, kid ? { kid } : {});
			const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
			const body = Buffer.from(JSON.stringify({ sub: "x" })).toString("base64url");
			const signature = sign("sha256", Buffer.from(`${header}.${body}`), rsa.privateKey).toString(
				"base64url",
			);
			const token = decodeJwt(`${header}.${body}.${signature}`);
			expect(() => verifyJwtSignature(token, [jwk("a")])).not.toThrow();
			expect(() => verifyJwtSignature(token, [jwk("a"), jwk("b")])).toThrow(/several/);
			expect(() => verifyJwtSignature(token, [{ ...jwk("a"), use: "enc" }])).toThrow(/No key/);
			expect(() => verifyJwtSignature(token, [{ ...jwk("a"), alg: "RS384" }])).toThrow(/No key/);
		});

		it("refuses RSA keys shorter than 2048 bits and keys of the wrong type for the algorithm", async () => {
			const small = generateKeyPairSync("rsa", { modulusLength: 1024 });
			const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k" })).toString("base64url");
			const body = Buffer.from(JSON.stringify({ sub: "x" })).toString("base64url");
			const signature = sign("sha256", Buffer.from(`${header}.${body}`), small.privateKey).toString(
				"base64url",
			);
			const token = decodeJwt(`${header}.${body}.${signature}`);
			expect(() => verifyJwtSignature(token, [jwkOf(small.publicKey, { kid: "k" })])).toThrow(
				/signature/,
			);
			const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
			expect(() => verifyJwtSignature(token, [jwkOf(ec.publicKey, { kid: "k" })])).toThrow(
				/No key/,
			);
			expect(() => verifyJwtSignature(token, [{ kty: "oct", k: "c2VjcmV0", kid: "k" }])).toThrow(
				/No key/,
			);
		});

		it("refreshes the key set once after a rotation, at most every thirty seconds", async () => {
			const t0 = Date.now();
			await verify(fake.idToken(AUTH_URL), t0);
			fake.rotateKeys();
			const rotated = fake.idToken(AUTH_URL);
			// Too soon after the last fetch: the stale key set is kept, the token is refused.
			await expect(verify(rotated, t0 + 5_000)).rejects.toThrow(JwtError);
			const fetchesBefore = fake.requests.filter((r) => r.path === "/jwks").length;
			await expect(verify(rotated, t0 + 40_000)).resolves.toBeDefined();
			expect(fake.requests.filter((r) => r.path === "/jwks").length).toBe(fetchesBefore + 1);
		});
	});

	describe("token exchange", () => {
		const input = {
			clientId: "c",
			clientSecret: "s3cret",
			approvedHost: "",
			code: "x",
			redirectUri: "http://127.0.0.1/cb",
			codeVerifier: "v",
		};

		it("sends the secret only to the approved host", async () => {
			const meta = { token_endpoint: "http://127.0.0.1:9/token" };
			await expect(
				exchangeCode(meta, { ...input, approvedHost: "127.0.0.1:1" }, policy),
			).rejects.toThrow(/another host/);
			await expect(
				exchangeCode(meta, { ...input, approvedHost: "127.0.0.1" }, policy),
			).rejects.toThrow(/another host/);
		});

		it("uses client_secret_post when basic is not offered, and refuses when neither is", async () => {
			let seen: { headers?: Record<string, string>; body?: string } = {};
			const fetcher = async (req: { headers?: Record<string, string>; body?: string }) => {
				seen = req;
				return { status: 200, body: JSON.stringify({ id_token: "tok" }), headers: {} };
			};
			const call = (methods: string[]) =>
				exchangeCode(
					{
						token_endpoint: "https://idp.example/token",
						token_endpoint_auth_methods_supported: methods,
					},
					{ ...input, approvedHost: "idp.example" },
					{ allowPrivate: false, fetcher: fetcher as never },
				);
			await expect(call(["client_secret_post"])).resolves.toBe("tok");
			expect(seen.headers?.authorization).toBeUndefined();
			expect(seen.body).toContain("client_secret=s3cret");
			await expect(call(["client_secret_basic", "client_secret_post"])).resolves.toBe("tok");
			expect(seen.headers?.authorization).toMatch(/^Basic /);
			expect(seen.body).not.toContain("s3cret");
			await expect(call(["private_key_jwt"])).rejects.toThrow(/client authentication/);
		});
	});
});
