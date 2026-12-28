import { createHmac, randomBytes } from "node:crypto";

/** Source of random bytes. Each call returns a chunk of at least one byte. */
export type RandomSource = () => Uint8Array;

export type ByteSource = {
	take(count: number): Uint8Array;
};

/** The platform default: 64 bytes of OS randomness per pull. */
export const systemRandom: RandomSource = () => randomBytes(64);

export function createByteSource(random: RandomSource): ByteSource {
	let buffer = new Uint8Array(0);
	let position = 0;
	return {
		take(count) {
			const out = new Uint8Array(count);
			let filled = 0;
			while (filled < count) {
				if (position >= buffer.length) {
					const chunk = random();
					if (chunk.length === 0) throw new Error("random source returned no bytes");
					// Copy: a seeded source may reuse its buffer between calls.
					buffer = Uint8Array.from(chunk);
					position = 0;
				}
				const n = Math.min(count - filled, buffer.length - position);
				out.set(buffer.subarray(position, position + n), filled);
				filled += n;
				position += n;
			}
			return out;
		},
	};
}

const PASSWORD_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
// Largest multiple of 62 that fits in a byte; larger bytes are rejected to avoid modulo bias.
const PASSWORD_LIMIT = 248;

const MAX_HELPER_LENGTH = 4096;

/**
 * Alphanumeric only, so the value is safe inside URLs, connection strings and shell-free argv
 * without escaping (upstream Dokploy also emits symbols, which break DSNs).
 */
export function randomPassword(src: ByteSource, length: number): string {
	let out = "";
	while (out.length < length) {
		const chunk = src.take(Math.max(16, length - out.length));
		for (const byte of chunk) {
			if (byte >= PASSWORD_LIMIT) continue;
			out += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
			if (out.length === length) break;
		}
	}
	return out;
}

/** `bytes` random bytes, standard base64 (so the output length is 4 * ceil(bytes / 3)). */
export function randomBase64(src: ByteSource, bytes: number): string {
	return Buffer.from(src.take(bytes)).toString("base64");
}

/** Exactly `length` lowercase hex characters. */
export function randomHex(src: ByteSource, length: number): string {
	return Buffer.from(src.take(Math.ceil(length / 2)))
		.toString("hex")
		.slice(0, length);
}

export function randomUuid(src: ByteSource): string {
	const b = src.take(16);
	b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
	b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
	const hex = Buffer.from(b).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ADJECTIVES = ["calm", "quick", "bright", "steady", "quiet", "brisk", "keen", "sunny"];
const NOUNS = ["otter", "falcon", "maple", "harbor", "comet", "willow", "badger", "ember"];

function randomUsername(src: ByteSource): string {
	const [a = 0, n = 0, hi = 0, lo = 0] = src.take(4);
	const num = ((hi << 8) | lo) % 1000;
	return `${ADJECTIVES[a % ADJECTIVES.length]}${NOUNS[n % NOUNS.length]}${num}`;
}

function randomPort(src: ByteSource): number {
	const [hi = 0, lo = 0] = src.take(2);
	return 10_000 + (((hi << 8) | lo) % 55_535);
}

function base64Url(input: Buffer | string): string {
	return Buffer.from(input).toString("base64url");
}

export function signHs256Jwt(secret: string, payload: Record<string, unknown>): string {
	const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
	const body = base64Url(JSON.stringify(payload));
	const signature = createHmac("sha256", secret).update(`${header}.${body}`).digest();
	return `${header}.${body}.${base64Url(signature)}`;
}

export type HelperDeps = {
	src: ByteSource;
	now: () => Date;
	/** Resolves a variable name to its text, or undefined when no such variable exists. */
	variable: (name: string) => string | undefined;
};

export type HelperResult = {
	text: string;
	/** True when the value is key material, a password or a token that must never be plain env. */
	secret: boolean;
};

function lengthArg(helper: string, raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw === "") return fallback;
	if (!/^\d{1,5}$/.test(raw))
		throw new Error(`\${${helper}:${raw}} needs a positive integer length`);
	const n = Number(raw);
	if (n < 1 || n > MAX_HELPER_LENGTH) {
		throw new Error(`\${${helper}:${raw}} length must be between 1 and ${MAX_HELPER_LENGTH}`);
	}
	return n;
}

function parseInstant(helper: string, raw: string): number {
	const t = new Date(raw).getTime();
	if (Number.isNaN(t)) throw new Error(`\${${helper}:${raw}} is not a valid ISO 8601 date`);
	return t;
}

function jwtHelper(rest: string[], deps: HelperDeps): HelperResult {
	const [secretRef, payloadRef] = rest;
	if (rest.length === 1 && secretRef && /^\d{1,3}$/.test(secretRef)) {
		// Legacy upstream form `${jwt:N}`: N random bytes as hex, not a real JWT.
		return { text: randomHex(deps.src, lengthArg("jwt", secretRef, 32) * 2), secret: true };
	}
	if (!secretRef)
		throw new Error("the jwt helper needs a secret: jwt:secret_variable[:payload_variable]");
	const secret = deps.variable(secretRef) ?? secretRef;
	const payloadText = payloadRef === undefined ? "{}" : (deps.variable(payloadRef) ?? payloadRef);
	let payload: unknown;
	try {
		payload = JSON.parse(payloadText);
	} catch {
		throw new Error(`\${jwt:${rest.join(":")}} payload is not valid JSON`);
	}
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
		throw new Error(`\${jwt:${rest.join(":")}} payload must be a JSON object`);
	}
	return { text: signHs256Jwt(secret, payload as Record<string, unknown>), secret: true };
}

/**
 * Evaluates one `${...}` helper token (without the braces). Returns null when the token is not a
 * helper name so the caller can treat it as a variable reference. `${domain}` is handled by the caller.
 */
export function runHelper(token: string, deps: HelperDeps): HelperResult | null {
	const [name = "", ...rest] = token.split(":");
	const arg = rest.join(":");
	switch (name) {
		case "password":
			return { text: randomPassword(deps.src, lengthArg(name, arg, 16)), secret: true };
		case "base64":
			return { text: randomBase64(deps.src, lengthArg(name, arg, 32)), secret: true };
		case "hash":
			return { text: randomHex(deps.src, lengthArg(name, arg, 8)), secret: true };
		case "uuid":
			if (rest.length > 0) throw new Error("the uuid helper takes no argument");
			return { text: randomUuid(deps.src), secret: true };
		case "jwt":
			return jwtHelper(rest, deps);
		case "username":
			if (rest.length > 0) throw new Error("the username helper takes no argument");
			return { text: randomUsername(deps.src), secret: false };
		case "email":
			if (rest.length > 0) throw new Error("the email helper takes no argument");
			return { text: `${randomUsername(deps.src)}@example.com`, secret: false };
		case "randomPort":
			return { text: String(randomPort(deps.src)), secret: false };
		case "timestamp":
		case "timestampms":
			return {
				text: String(arg ? parseInstant(name, arg) : deps.now().getTime()),
				secret: false,
			};
		case "timestamps":
			return {
				text: String(Math.round((arg ? parseInstant(name, arg) : deps.now().getTime()) / 1000)),
				secret: false,
			};
		default:
			return null;
	}
}
