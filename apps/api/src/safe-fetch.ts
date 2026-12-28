import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TLSSocket, connect as tlsConnect } from "node:tls";
import {
	type AddressClass,
	AppError,
	classifyAddress,
	isLanAddress,
	isMetadataAddress,
} from "@wcws/shared";

/**
 * Outbound HTTP for operator-supplied URLs (git provider APIs, registry endpoints). The control plane
 * must not become a proxy into the internal network, so every request:
 *  - resolves the host itself and refuses loopback, private, link-local (cloud metadata), CGNAT,
 *    multicast and reserved ranges, IPv4-mapped and NAT64/6to4 forms included;
 *  - connects to the address it validated (no second DNS lookup, so rebinding cannot swap it);
 *  - never follows redirects, caps the response size and the total time.
 * Loopback is allowed only when the caller opts in (organization setting for local registries).
 */

/**
 * `allowLoopback` admits loopback only (local registries). `allowPrivate` is the organization opt-in for
 * self-hosted services on the LAN: it admits loopback and RFC 1918, CGNAT and unique-local ranges, but never
 * link-local (cloud metadata), multicast or the other reserved blocks.
 */
export type GuardOptions = { allowLoopback?: boolean; allowPrivate?: boolean };

const allowed = (cls: AddressClass, opts: GuardOptions, ip: string): boolean =>
	!isMetadataAddress(ip) &&
	(cls === "public" ||
		(cls === "loopback" && (opts.allowLoopback === true || opts.allowPrivate === true)) ||
		(cls === "blocked" && opts.allowPrivate === true && isLanAddress(ip)));

const blockedHost = (): AppError =>
	new AppError(
		"BAD_REQUEST",
		"That address points at a private or internal network and is not allowed.",
	);

/** Strip the brackets Node keeps on IPv6 hostnames. */
const bareHost = (hostname: string): string => hostname.replace(/^\[|\]$/g, "").toLowerCase();

/**
 * Synchronous checks on a URL that need no DNS: scheme, credentials, IP literals and names that
 * can only mean "this machine". Used at input validation time; `safeFetch` repeats the full check
 * after resolving DNS.
 */
export function assertSafeUrlSyntax(
	url: URL,
	opts: GuardOptions & { allowHttp?: boolean; allowPlainHttp?: boolean } = {},
): void {
	if (
		url.protocol !== "https:" &&
		!((opts.allowHttp || opts.allowPlainHttp) && url.protocol === "http:")
	) {
		throw new AppError("BAD_REQUEST", "Only https URLs are allowed.");
	}
	if (url.username || url.password) {
		throw new AppError("BAD_REQUEST", "URLs must not contain credentials.");
	}
	const host = bareHost(url.hostname);
	if (isIP(host) !== 0) {
		const cls = classifyAddress(host);
		if (!allowed(cls, opts, host)) throw blockedHost();
		if (url.protocol === "http:" && cls === "public" && !opts.allowPlainHttp) {
			throw new AppError("BAD_REQUEST", "Only https URLs are allowed.");
		}
		return;
	}
	if (
		!opts.allowLoopback &&
		!opts.allowPrivate &&
		(host === "localhost" ||
			host.endsWith(".localhost") ||
			host.endsWith(".local") ||
			host.endsWith(".internal"))
	) {
		throw blockedHost();
	}
}

export type Resolver = (hostname: string) => Promise<string[]>;

const defaultResolver: Resolver = async (hostname) => {
	const all = await dnsLookup(hostname, { all: true, verbatim: true });
	return all.map((a) => a.address);
};

/** Resolve a host and keep only the addresses the policy allows. Throws when none is acceptable. */
export async function resolveAllowed(
	hostname: string,
	opts: GuardOptions = {},
	resolver: Resolver = defaultResolver,
): Promise<string[]> {
	const host = bareHost(hostname);
	let addresses: string[];
	if (isIP(host) !== 0) addresses = [host];
	else {
		try {
			addresses = await resolver(host);
		} catch {
			throw new AppError("BAD_REQUEST", "The host name could not be resolved.");
		}
	}
	if (addresses.length === 0)
		throw new AppError("BAD_REQUEST", "The host name could not be resolved.");
	// One bad answer poisons the lot: a name that also resolves internally is not trusted.
	if (!addresses.every((a) => allowed(classifyAddress(a), opts, a))) throw blockedHost();
	return addresses;
}

export type SafeRequest = {
	url: URL;
	/** GET unless a body is sent; HEAD asks for the headers only (uptime checks). */
	method?: "GET" | "HEAD" | "POST" | "PATCH";
	headers?: Record<string, string>;
	/** Request body (POST). Sent as is; set `content-type` in `headers`. */
	body?: string;
	timeoutMs?: number;
	maxBytes?: number;
	/** Permit loopback targets and, only for them, plain http. */
	allowLoopback?: boolean;
	/** Organization opt-in for LAN targets (see `GuardOptions`); plain http is then allowed for non-public addresses only. */
	allowPrivate?: boolean;
	resolver?: Resolver;
	/** Permit plain http to public hosts too. For requests that carry nothing secret (uptime checks); every other guard still applies. */
	allowPlainHttp?: boolean;
	/** Certificate verification; on unless a caller turns it off for one host (an uptime check of a self-signed service). */
	verifyTls?: boolean;
	/** Stop reading at `maxBytes` and return what arrived, instead of failing with "too large". */
	truncateAtMax?: boolean;
	/**
	 * Stream a 200 response into this new file (mode 0600, never overwritten) instead of holding it in memory: for
	 * packages too large for `body`. `maxBytes` still caps it, the response then carries `sha256` and `bytes`, and
	 * `body` is empty. A file that did not complete is removed.
	 */
	saveTo?: string;
};

export type SafeResponse = {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
	/** Only with `saveTo` and a 200: SHA-256 (hex) and size of the saved file. */
	sha256?: string;
	bytes?: number;
	/** Https only: when the certificate the server presented expires (ISO 8601). */
	tlsExpiresAt?: string;
};

export type OutboundFetch = (req: SafeRequest) => Promise<SafeResponse>;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

/** The one message for transport failures (refused, reset, timed out), so callers can tell "try again" from "refused by the guard". */
export const SERVER_UNREACHABLE = "The server could not be reached.";

/** GET or POST with the SSRF guard. Connection-level failures reject with an AppError carrying no internals. */
export const safeFetch: OutboundFetch = async (req) => {
	const { url } = req;
	const opts: GuardOptions = {
		allowLoopback: req.allowLoopback === true,
		allowPrivate: req.allowPrivate === true,
	};
	assertSafeUrlSyntax(url, {
		...opts,
		allowHttp: opts.allowLoopback || opts.allowPrivate,
		allowPlainHttp: req.allowPlainHttp === true,
	});
	const addresses = await resolveAllowed(url.hostname, opts, req.resolver);
	if (url.protocol === "http:" && req.allowPlainHttp !== true) {
		const plainOk = addresses.every((a) =>
			opts.allowPrivate ? classifyAddress(a) !== "public" : classifyAddress(a) === "loopback",
		);
		if (!plainOk) throw new AppError("BAD_REQUEST", "Only https URLs are allowed.");
	}

	return connectAny(addresses, req.timeoutMs ?? DEFAULT_TIMEOUT_MS, (address, remainingMs) =>
		requestOnce(req, address, remainingMs),
	);
};

/** Try up to three validated addresses inside one deadline. A guard refusal stops at once; a transport failure moves on. */
async function connectAny<T>(
	addresses: readonly string[],
	timeoutMs: number,
	attempt: (address: string, remainingMs: number) => Promise<T>,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	for (const address of addresses.slice(0, 3)) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) break;
		try {
			return await attempt(address, remaining);
		} catch (e) {
			lastError = e;
			if (e instanceof AppError) throw e;
		}
	}
	throw new AppError(
		"BAD_REQUEST",
		SERVER_UNREACHABLE,
		lastError instanceof Error ? { cause: lastError.message } : undefined,
	);
}

export type SafeSocketRequest = GuardOptions & {
	host: string;
	port: number;
	timeoutMs?: number;
	resolver?: Resolver;
};

function allowedAddressesFor(req: SafeSocketRequest): Promise<string[]> {
	const opts: GuardOptions = {
		allowLoopback: req.allowLoopback === true,
		allowPrivate: req.allowPrivate === true,
	};
	assertSafeUrlSyntax(new URL(`https://${req.host}`), opts);
	return resolveAllowed(req.host, opts, req.resolver);
}

/** Open and close one TCP connection to a validated address of `host`. Same guard as `safeFetch`. */
export async function safeTcpConnect(req: SafeSocketRequest): Promise<void> {
	const addresses = await allowedAddressesFor(req);
	await connectAny(addresses, req.timeoutMs ?? DEFAULT_TIMEOUT_MS, (address, remainingMs) => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const socket = netConnect({ host: address, port: req.port });
		const timer = setTimeout(() => socket.destroy(new Error("timeout")), remainingMs);
		socket.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		socket.once("connect", () => {
			clearTimeout(timer);
			socket.destroy();
			resolve();
		});
		return promise;
	});
}

/**
 * Complete a TLS handshake with a validated address of `host` and report when the certificate it presented expires
 * and whether it verifies. The certificate is read even when it does not verify, so an expired one can be reported.
 */
export async function safeTlsPeer(
	req: SafeSocketRequest,
): Promise<{ expiresAt: string; authorized: boolean }> {
	const addresses = await allowedAddressesFor(req);
	return connectAny(addresses, req.timeoutMs ?? DEFAULT_TIMEOUT_MS, (address, remainingMs) => {
		const { promise, resolve, reject } = Promise.withResolvers<{
			expiresAt: string;
			authorized: boolean;
		}>();
		const socket = tlsConnect({
			host: address,
			port: req.port,
			...(isIP(bareHost(req.host)) === 0 ? { servername: bareHost(req.host) } : {}),
			rejectUnauthorized: false,
		});
		const timer = setTimeout(() => socket.destroy(new Error("timeout")), remainingMs);
		socket.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		socket.once("secureConnect", () => {
			clearTimeout(timer);
			const expiresAt = peerCertificateExpiry(socket);
			const authorized = socket.authorized;
			socket.destroy();
			if (expiresAt === null) reject(new Error("no certificate"));
			else resolve({ expiresAt, authorized });
		});
		return promise;
	});
}

function requestOnce(req: SafeRequest, address: string, timeoutMs: number): Promise<SafeResponse> {
	const { url } = req;
	const maxBytes = req.maxBytes ?? DEFAULT_MAX_BYTES;
	const secure = url.protocol === "https:";
	const literal = isIP(bareHost(url.hostname)) !== 0;
	const { promise, resolve, reject } = Promise.withResolvers<SafeResponse>();
	const call = secure ? httpsRequest : httpRequest;
	const clientReq = call({
		host: address,
		port: url.port ? Number(url.port) : secure ? 443 : 80,
		path: `${url.pathname}${url.search}`,
		method: req.method ?? "GET",
		// Connect to the validated address, but present the real name for Host and TLS verification.
		headers: {
			host: url.host,
			accept: "application/json",
			...(req.body === undefined ? {} : { "content-length": String(Buffer.byteLength(req.body)) }),
			...req.headers,
		},
		...(secure && !literal ? { servername: bareHost(url.hostname) } : {}),
		...(secure && req.verifyTls === false ? { rejectUnauthorized: false } : {}),
		agent: false,
	});
	const timer = setTimeout(() => clientReq.destroy(new Error("timeout")), timeoutMs);
	clientReq.on("error", (e) => {
		clearTimeout(timer);
		reject(e);
	});
	clientReq.on("response", (res) => {
		const tlsExpiresAt = peerCertificateExpiry(res.socket);
		if (req.saveTo !== undefined && res.statusCode === 200) {
			saveResponse(res, req.saveTo, maxBytes).then(
				(saved) => {
					clearTimeout(timer);
					resolve({ status: 200, headers: res.headers, body: "", ...saved });
				},
				(e: unknown) => {
					clearTimeout(timer);
					reject(e);
				},
			);
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		let finished = false;
		const finish = (): void => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			resolve({
				status: res.statusCode ?? 0,
				headers: res.headers,
				body: Buffer.concat(chunks).toString("utf8"),
				...(tlsExpiresAt === null ? {} : { tlsExpiresAt }),
			});
		};
		res.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) {
				res.destroy();
				if (req.truncateAtMax) {
					chunks.push(chunk.subarray(0, chunk.length - (size - maxBytes)));
					finish();
					return;
				}
				clearTimeout(timer);
				reject(new AppError("BAD_REQUEST", "The response was too large."));
				return;
			}
			chunks.push(chunk);
		});
		res.on("error", (e) => {
			if (finished) return;
			clearTimeout(timer);
			reject(e);
		});
		res.on("end", finish);
	});
	clientReq.end(req.body);
	return promise;
}

/** Expiry of the certificate a TLS peer presented, or null for a plain connection. */
function peerCertificateExpiry(socket: Socket): string | null {
	if (!(socket instanceof TLSSocket)) return null;
	const validTo = socket.getPeerCertificate().valid_to;
	if (!validTo) return null;
	const at = new Date(validTo);
	return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** Hashes and counts a download and aborts it the moment it passes `limit` bytes. */
class SaveMeter extends Transform {
	bytes = 0;
	private readonly hash = createHash("sha256");

	constructor(private readonly limit: number) {
		super();
	}

	override _transform(
		chunk: Buffer,
		_encoding: BufferEncoding,
		done: (err?: Error | null, data?: Buffer) => void,
	): void {
		this.bytes += chunk.length;
		if (this.bytes > this.limit) {
			done(new AppError("BAD_REQUEST", "The response was too large."));
			return;
		}
		this.hash.update(chunk);
		done(null, chunk);
	}

	digest(): string {
		return this.hash.digest("hex");
	}
}

async function saveResponse(
	res: NodeJS.ReadableStream,
	path: string,
	maxBytes: number,
): Promise<{ sha256: string; bytes: number }> {
	const meter = new SaveMeter(maxBytes);
	try {
		await pipeline(res, meter, createWriteStream(path, { flags: "wx", mode: 0o600 }));
	} catch (e) {
		// "wx" refused to overwrite: that file is not ours to delete.
		if (!(e instanceof Error && "code" in e && e.code === "EEXIST"))
			await rm(path, { force: true });
		throw e;
	}
	return { sha256: meter.digest(), bytes: meter.bytes };
}

let outbound: OutboundFetch = safeFetch;

/** What service code calls. Replaced only by tests that need a fake provider API; production always uses `safeFetch`. */
export const outboundFetch: OutboundFetch = (req) => outbound(req);

export function setOutboundFetch(fetcher: OutboundFetch | null): void {
	outbound = fetcher ?? safeFetch;
}
