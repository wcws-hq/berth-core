import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { TLSSocket, connect as tlsConnect } from "node:tls";
import {
	AppError,
	type HttpCheckConfig,
	isAddressAllowed,
	judgeHttpAnswer,
	judgeTlsPeer,
	type Op,
	PROBE_MAX_BODY_BYTES,
	PROBE_MAX_REDIRECTS,
	type ProbeResult,
	tlsDaysLeft,
} from "@wcws/shared";
import type { Clock } from "./util";

export type ProbeOp = Extract<Op, { kind: "probe.run" }>;

export type ProbeHttpRequest = {
	/** The address the connection goes to. The caller validated it; the host name only feeds `Host` and TLS. */
	address: string;
	url: URL;
	method: "GET" | "HEAD";
	timeoutMs: number;
	maxBytes: number;
	verifyTls: boolean;
};
export type ProbeHttpResponse = {
	status: number;
	/** The `location` header only: nothing else of the response is looked at. */
	location: string | null;
	body: string;
	/** ISO 8601 expiry of the certificate the server presented (https only). */
	tlsExpiresAt: string | null;
};

/** Everything a probe does on the network. The dispatcher test replaces it, so no probe test needs a socket. */
export type ProbeNetwork = {
	resolve(host: string): Promise<string[]>;
	request(req: ProbeHttpRequest): Promise<ProbeHttpResponse>;
	tcp(address: string, port: number, timeoutMs: number): Promise<void>;
	tls(
		address: string,
		host: string,
		port: number,
		timeoutMs: number,
	): Promise<{ expiresAt: string; authorized: boolean }>;
};

const refusal = (): AppError =>
	new AppError("POLICY_VIOLATION", "The target address is not allowed from this node.");

/**
 * Resolves `host` and checks every address it stands for. Where a connection may go: cloud metadata addresses never,
 * a public address always, loopback and the node's own private networks only when the control plane said so
 * (`allowPrivate`).
 */
export async function validatedAddresses(
	network: Pick<ProbeNetwork, "resolve">,
	host: string,
	allowPrivate: boolean,
): Promise<string[]> {
	const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
	const addresses = isIP(bare) !== 0 ? [bare] : await network.resolve(bare);
	if (addresses.length === 0) throw new AppError("BAD_REQUEST", "The host name did not resolve.");
	// One bad answer poisons the lot: a name that also resolves to a forbidden address is not trusted.
	if (!addresses.every((a) => isAddressAllowed(a, allowPrivate))) throw refusal();
	return addresses;
}

/** Tries up to three validated addresses inside one deadline and returns the first success. */
async function firstThat<T>(
	addresses: readonly string[],
	deadline: number,
	clock: Clock,
	attempt: (address: string, remainingMs: number) => Promise<T>,
): Promise<T> {
	let last: unknown = new Error("timeout");
	for (const address of addresses.slice(0, 3)) {
		const remaining = deadline - clock.now();
		if (remaining <= 0) break;
		try {
			return await attempt(address, remaining);
		} catch (e) {
			last = e;
		}
	}
	throw last;
}

function failure(error: string, started: number, clock: Clock, extra: Partial<ProbeResult> = {}) {
	return {
		ok: false,
		latencyMs: Math.max(0, Math.round(clock.now() - started)),
		error,
		...extra,
	} satisfies ProbeResult;
}

/** A short reason that carries nothing but the class of failure. */
function reasonOf(e: unknown): string {
	if (e instanceof AppError) return e.message;
	const code = e instanceof Error && "code" in e ? String(e.code) : "";
	if (code === "ECONNREFUSED") return "Connection refused.";
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The host name did not resolve.";
	if (code === "ECONNRESET") return "Connection reset.";
	if (e instanceof Error && e.message === "timeout") return "Timed out.";
	if (
		code.startsWith("CERT_") ||
		code.startsWith("ERR_TLS") ||
		code === "DEPTH_ZERO_SELF_SIGNED_CERT"
	) {
		return "The TLS certificate could not be verified.";
	}
	return "The target could not be reached.";
}

export type ProbeDeps = { network: ProbeNetwork; clock: Clock; signal: AbortSignal };

/**
 * Run one uptime probe from this node. Never rejects: a refusal or a failure is a result with `ok: false` and a
 * short generic reason, so the control plane can tell "the target is down" from "this node could not ask".
 */
export async function runProbe(op: ProbeOp, deps: ProbeDeps): Promise<ProbeResult> {
	const { clock } = deps;
	const started = clock.now();
	const deadline = started + op.timeoutSec * 1000;
	try {
		if (deps.signal.aborted) return failure("The probe was cancelled.", started, clock);
		switch (op.target.type) {
			case "http":
				return await probeHttp(op.target, op, deps, started, deadline);
			case "tcp": {
				const addresses = await validatedAddresses(deps.network, op.target.host, op.allowPrivate);
				const { port } = op.target;
				await firstThat(addresses, deadline, clock, (a, ms) => deps.network.tcp(a, port, ms));
				return { ok: true, latencyMs: Math.max(0, Math.round(clock.now() - started)) };
			}
			case "tls-expiry": {
				const { host, port } = op.target;
				const addresses = await validatedAddresses(deps.network, host, op.allowPrivate);
				const peer = await firstThat(addresses, deadline, clock, (a, ms) =>
					deps.network.tls(a, host, port, ms),
				);
				const judged = judgeTlsPeer(peer, new Date(clock.now()));
				if (!judged.ok) {
					return failure(judged.error, started, clock, {
						...(judged.tlsDaysLeft === undefined ? {} : { tlsDaysLeft: judged.tlsDaysLeft }),
					});
				}
				return {
					ok: true,
					latencyMs: Math.max(0, Math.round(clock.now() - started)),
					tlsDaysLeft: judged.tlsDaysLeft,
				};
			}
		}
	} catch (e) {
		return failure(reasonOf(e), started, clock);
	}
}

async function probeHttp(
	target: HttpCheckConfig,
	op: ProbeOp,
	deps: ProbeDeps,
	started: number,
	deadline: number,
): Promise<ProbeResult> {
	const { network, clock } = deps;
	let url = new URL(target.url);
	let tlsExpiresAt: string | null = null;
	for (let hop = 0; hop <= PROBE_MAX_REDIRECTS; hop++) {
		const addresses = await validatedAddresses(network, url.hostname, op.allowPrivate);
		const response = await firstThat(addresses, deadline, clock, (address, timeoutMs) =>
			network.request({
				address,
				url,
				method: target.method,
				timeoutMs,
				maxBytes: PROBE_MAX_BODY_BYTES,
				verifyTls: target.verifyTls,
			}),
		);
		tlsExpiresAt = response.tlsExpiresAt ?? tlsExpiresAt;
		const days = tlsExpiresAt === null ? null : tlsDaysLeft(tlsExpiresAt, new Date(clock.now()));
		const latencyMs = Math.max(0, Math.round(clock.now() - started));
		const tls = days === null ? {} : { tlsDaysLeft: days };
		const redirected =
			response.status >= 300 && response.status < 400 && response.location !== null;
		if (redirected && target.followRedirects) {
			const next = sameHostHttps(url, response.location);
			if (next === null) {
				return failure(
					"A redirect to a different host or to plain http was not followed.",
					started,
					clock,
					{
						statusCode: response.status,
						...tls,
					},
				);
			}
			url = next;
			continue;
		}
		const judged = judgeHttpAnswer(target, { status: response.status, body: response.body });
		return judged.ok
			? { ok: true, statusCode: response.status, latencyMs, ...tls }
			: { ok: false, statusCode: response.status, latencyMs, error: judged.error, ...tls };
	}
	return failure("Too many redirects.", started, clock);
}

/** The redirect target when it stays on the same host over https, otherwise null. */
function sameHostHttps(from: URL, location: string | null): URL | null {
	if (location === null) return null;
	try {
		const next = new URL(location, from);
		return next.protocol === "https:" && next.host === from.host && next.username === ""
			? next
			: null;
	} catch {
		return null;
	}
}

/* ------------------------------------------------------------------ the real network */

function peerExpiry(socket: Socket): string | null {
	if (!(socket instanceof TLSSocket)) return null;
	const validTo = socket.getPeerCertificate().valid_to;
	const at = validTo ? new Date(validTo) : null;
	return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

export const systemProbeNetwork: ProbeNetwork = {
	async resolve(host) {
		return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
	},

	request(req) {
		const { url } = req;
		const secure = url.protocol === "https:";
		const literal = isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0;
		return new Promise<ProbeHttpResponse>((resolve, reject) => {
			const call = secure ? httpsRequest : httpRequest;
			const clientReq = call({
				host: req.address,
				port: url.port ? Number(url.port) : secure ? 443 : 80,
				path: `${url.pathname}${url.search}`,
				method: req.method,
				headers: { host: url.host, accept: "*/*", "user-agent": "wcws-uptime/1" },
				...(secure && !literal ? { servername: url.hostname } : {}),
				...(secure && !req.verifyTls ? { rejectUnauthorized: false } : {}),
				agent: false,
			});
			const timer = setTimeout(() => clientReq.destroy(new Error("timeout")), req.timeoutMs);
			clientReq.on("error", (e) => {
				clearTimeout(timer);
				reject(e);
			});
			clientReq.on("response", (res) => {
				const tlsExpiresAt = peerExpiry(res.socket);
				const chunks: Buffer[] = [];
				let size = 0;
				let done = false;
				const finish = (): void => {
					if (done) return;
					done = true;
					clearTimeout(timer);
					const location = res.headers.location;
					resolve({
						status: res.statusCode ?? 0,
						location: typeof location === "string" ? location : null,
						body: Buffer.concat(chunks).toString("utf8"),
						tlsExpiresAt,
					});
				};
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > req.maxBytes) {
						// Enough to judge: stop reading rather than failing a large page.
						chunks.push(chunk.subarray(0, chunk.length - (size - req.maxBytes)));
						res.destroy();
						finish();
						return;
					}
					chunks.push(chunk);
				});
				res.on("error", (e) => {
					if (done) return;
					clearTimeout(timer);
					reject(e);
				});
				res.on("end", finish);
			});
			clientReq.end();
		});
	},

	tcp(address, port, timeoutMs) {
		return new Promise<void>((resolve, reject) => {
			const socket = netConnect({ host: address, port });
			const timer = setTimeout(() => socket.destroy(new Error("timeout")), timeoutMs);
			socket.once("error", (e) => {
				clearTimeout(timer);
				reject(e);
			});
			socket.once("connect", () => {
				clearTimeout(timer);
				socket.destroy();
				resolve();
			});
		});
	},

	tls(address, host, port, timeoutMs) {
		return new Promise((resolve, reject) => {
			const literal = isIP(host) !== 0;
			const socket = tlsConnect({
				host: address,
				port,
				...(literal ? {} : { servername: host }),
				// Read the certificate even when it would not verify, then report the verdict ourselves.
				rejectUnauthorized: false,
			});
			const timer = setTimeout(() => socket.destroy(new Error("timeout")), timeoutMs);
			socket.once("error", (e) => {
				clearTimeout(timer);
				reject(e);
			});
			socket.once("secureConnect", () => {
				clearTimeout(timer);
				const expiresAt = peerExpiry(socket);
				const authorized = socket.authorized;
				socket.destroy();
				if (expiresAt === null) reject(new Error("no certificate"));
				else resolve({ expiresAt, authorized });
			});
		});
	},
};
