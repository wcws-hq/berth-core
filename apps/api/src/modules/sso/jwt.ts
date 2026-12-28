import { constants, createPublicKey, type KeyObject, verify } from "node:crypto";
import { z } from "zod";

/**
 * Signature checking for ID tokens, with node:crypto only. The algorithm is never taken from the token on trust:
 * it has to be one of the asymmetric algorithms below, the key has to be a public key from the provider's JWKS whose
 * type fits that algorithm, and there is no code path that uses a key as an HMAC secret. That is what stops
 * the two classic attacks: `alg: none` (not in the list) and `alg: HS256` signed with the public key (not in the list,
 * and an RSA or EC key cannot be used for it anyway).
 */
const ALLOWED_ALGORITHMS = [
	"RS256",
	"RS384",
	"RS512",
	"PS256",
	"PS384",
	"PS512",
	"ES256",
	"ES384",
	"ES512",
] as const;
type Algorithm = (typeof ALLOWED_ALGORITHMS)[number];

const HASH: Record<Algorithm, string> = {
	RS256: "sha256",
	RS384: "sha384",
	RS512: "sha512",
	PS256: "sha256",
	PS384: "sha384",
	PS512: "sha512",
	ES256: "sha256",
	ES384: "sha384",
	ES512: "sha512",
};
const CURVE = { ES256: "P-256", ES384: "P-384", ES512: "P-521" } as const;
const MIN_RSA_BITS = 2048;
const MAX_TOKEN_CHARS = 16 * 1024;
const SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

export class JwtError extends Error {
	/** The failure is about the provider's keys (unknown key, bad signature): worth one refresh of the key set. */
	constructor(
		message: string,
		readonly keyRelated = false,
	) {
		super(message);
		this.name = "JwtError";
	}
}

export const JwkSchema = z.looseObject({
	kty: z.string(),
	kid: z.string().optional(),
	use: z.string().optional(),
	alg: z.string().optional(),
	crv: z.string().optional(),
});
export type Jwk = z.infer<typeof JwkSchema>;

const HeaderSchema = z.looseObject({
	alg: z.string(),
	kid: z.string().optional(),
	crit: z.unknown().optional(),
});
const PayloadSchema = z.record(z.string(), z.unknown());

export type DecodedJwt = {
	header: z.infer<typeof HeaderSchema> & { alg: string };
	payload: Record<string, unknown>;
	signingInput: string;
	signature: Buffer;
};

function parseSegment(segment: string, what: string): unknown {
	try {
		return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
	} catch {
		throw new JwtError(`The token ${what} is not valid JSON.`);
	}
}

/** Split a compact JWS and parse its header and payload. Checks the shape only; nothing in it is trusted yet. */
export function decodeJwt(token: string): DecodedJwt {
	if (token.length > MAX_TOKEN_CHARS) throw new JwtError("The token is too large.");
	const parts = token.split(".");
	const [h, p, s] = parts;
	if (parts.length !== 3 || !h || !p || !s || ![h, p, s].every((x) => SEGMENT_RE.test(x))) {
		throw new JwtError("The token is not a signed JWT.");
	}
	const header = HeaderSchema.safeParse(parseSegment(h, "header"));
	const payload = PayloadSchema.safeParse(parseSegment(p, "payload"));
	if (!header.success || !payload.success) throw new JwtError("The token is malformed.");
	return {
		header: header.data,
		payload: payload.data,
		signingInput: `${h}.${p}`,
		signature: Buffer.from(s, "base64url"),
	};
}

const isAllowed = (alg: string): alg is Algorithm =>
	(ALLOWED_ALGORITHMS as readonly string[]).includes(alg);

function keyFits(key: Jwk, alg: Algorithm): boolean {
	if (alg.startsWith("ES")) return key.kty === "EC" && key.crv === CURVE[alg as keyof typeof CURVE];
	return key.kty === "RSA";
}

function signatureHolds(alg: Algorithm, key: KeyObject, data: Buffer, signature: Buffer): boolean {
	try {
		if (alg.startsWith("PS")) {
			return verify(
				HASH[alg],
				data,
				{
					key,
					padding: constants.RSA_PKCS1_PSS_PADDING,
					saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
				},
				signature,
			);
		}
		if (alg.startsWith("ES"))
			return verify(HASH[alg], data, { key, dsaEncoding: "ieee-p1363" }, signature);
		return verify(HASH[alg], data, key, signature);
	} catch {
		// A signature of the wrong shape is a failed signature, never an exception that skips the rest of the checks.
		return false;
	}
}

/**
 * Verify the signature against the provider's keys. The key is picked by `kid` (or is the only fitting key when the
 * token names none), has to be flagged for signatures, and for RSA has to be at least 2048 bits.
 */
export function verifyJwtSignature(jwt: DecodedJwt, keys: readonly Jwk[]): void {
	const { alg, kid } = jwt.header;
	if (!isAllowed(alg))
		throw new JwtError(`The token algorithm ${JSON.stringify(alg)} is not accepted.`);
	if (jwt.header.crit !== undefined)
		throw new JwtError("The token uses critical headers, which are not supported.");
	const candidates = keys.filter(
		(k) =>
			(k.use === undefined || k.use === "sig") &&
			(k.alg === undefined || k.alg === alg) &&
			keyFits(k, alg) &&
			(kid === undefined || k.kid === kid),
	);
	if (candidates.length === 0) throw new JwtError("No key of the provider fits this token.", true);
	if (kid === undefined && candidates.length > 1) {
		throw new JwtError("The token names no key and several of the provider's keys fit.");
	}
	for (const jwk of candidates) {
		const key = (() => {
			try {
				return createPublicKey({ key: jwk, format: "jwk" });
			} catch {
				return null;
			}
		})();
		if (!key) continue;
		if (alg.startsWith("ES") ? key.asymmetricKeyType !== "ec" : key.asymmetricKeyType !== "rsa")
			continue;
		if (
			key.asymmetricKeyType === "rsa" &&
			(key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS
		) {
			continue;
		}
		if (signatureHolds(alg, key, Buffer.from(jwt.signingInput, "utf8"), jwt.signature)) return;
	}
	throw new JwtError("The token signature is not valid.", true);
}
