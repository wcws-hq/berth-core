import {
	createServer,
	request as httpRequest,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type OutgoingHttpHeaders,
	type Server,
	type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { setTimeout as sleepMs } from "node:timers/promises";
import { getLogger } from "@wcws/logger";
import type { EdgeEndpoint, SleepHost, SleepSupport, SleepTarget } from "@wcws/runtime";
import { HOSTNAME_RE, type WorkloadStatus } from "@wcws/shared";
import { type Clock, errorMessage } from "./util";

const log = getLogger("agent.waker");

/** Set on the request the waker forwards. A request that comes back carrying it went round in a circle. */
export const WAKER_HOP_HEADER = "x-wcws-waker-hop";
/** Set on the waker's own answer to a looped request, so the forwarder can tell it from an answer of the service. */
export const WAKER_LOOP_HEADER = "x-wcws-waker-loop";

/**
 * Port the waker listens on, on an address the edge proxy can reach and the internet cannot (see `wakerAddressFor`).
 * Fixed rather than random: the routes of sleeping workloads are files that name it and outlive the agent process.
 */
export const DEFAULT_WAKER_PORT = 18_099;

export type WakerLimits = {
	/** Largest request body the waker will hold and forward. */
	maxBodyBytes: number;
	/** Requests per host the waker accepts in a burst, and how many it refills per second. */
	burst: number;
	refillPerSec: number;
	/** Requests the waker holds open at once, over all hosts. */
	maxConcurrent: number;
	/** Longest the forwarded request may take, headers and body. */
	upstreamTimeoutMs: number;
	/** After a wake the proxy may still route the host to the waker for a moment: how often, and how long apart, to retry. */
	staleRouteRetries: number;
	staleRouteDelayMs: number;
	/** How long the list of sleeping workloads is trusted before it is read again. */
	targetsTtlMs: number;
	/** Minimum age of that list before an unknown host makes the waker read it again. */
	missRefreshMs: number;
	/** Rate of requests for hosts that belong to no workload here; they are answered 404 and cost nothing else. */
	unknownBurst: number;
	unknownRefillPerSec: number;
};

const DEFAULT_WAKER_LIMITS: WakerLimits = {
	maxBodyBytes: 8 * 1024 * 1024,
	burst: 12,
	refillPerSec: 2,
	maxConcurrent: 256,
	upstreamTimeoutMs: 60_000,
	staleRouteRetries: 12,
	staleRouteDelayMs: 400,
	targetsTtlMs: 5_000,
	missRefreshMs: 1_000,
	unknownBurst: 50,
	unknownRefillPerSec: 10,
};

export type WakerDeps = {
	sleep: SleepSupport;
	clock: Clock;
	/** Called with the status of a workload the waker woke, so the control plane learns of it at once. */
	onWoke?: (status: WorkloadStatus) => void;
	limits?: Partial<WakerLimits>;
};

/** Headers that describe one connection, not the message. They are never forwarded in either direction. */
const HOP_BY_HOP: Record<string, true> = {
	connection: true,
	"keep-alive": true,
	"proxy-authenticate": true,
	"proxy-authorization": true,
	"proxy-connection": true,
	te: true,
	trailer: true,
	"transfer-encoding": true,
	upgrade: true,
};

/** Removes hop-by-hop headers, including the ones the `Connection` header names. */
export function stripHopByHop(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
	const named = new Set(
		String(headers.connection ?? "")
			.split(",")
			.map((h) => h.trim().toLowerCase())
			.filter((h) => h !== ""),
	);
	const out: OutgoingHttpHeaders = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined || HOP_BY_HOP[name] === true || named.has(name)) continue;
		out[name] = value;
	}
	return out;
}

/** The host name of a `Host` header: lowercase, port removed, and only if it is a plain DNS name. */
export function hostOf(header: string | undefined): string | null {
	if (header === undefined || header.length > 255) return null;
	const host = header.replace(/:\d{1,5}$/, "").toLowerCase();
	return HOSTNAME_RE.test(host) && isIP(host) === 0 ? host : null;
}

function pathMatches(prefix: string, path: string): boolean {
	if (prefix === "/") return true;
	const bare = prefix.replace(/\/$/, "");
	return path === bare || path.startsWith(`${bare}/`);
}

function hostMatches(rule: SleepHost, host: string): boolean {
	if (!rule.wildcard) return rule.host === host;
	const base = rule.host.slice(2);
	const label = host.slice(0, host.length - base.length - 1);
	return host.endsWith(`.${base}`) && label !== "" && !label.includes(".");
}

export type MatchedSleeper = { target: SleepTarget; rule: SleepHost };

/**
 * The workload a request is for: exact hosts before wildcards, then the longest path prefix. Only workloads this
 * node runs and that opted in to sleeping are ever in `targets`, so nothing else can be reached through the waker.
 */
export function matchSleeper(
	targets: readonly SleepTarget[],
	host: string,
	path: string,
): MatchedSleeper | null {
	let best: { match: MatchedSleeper; exact: boolean } | null = null;
	for (const target of targets) {
		for (const rule of target.hosts) {
			if (!hostMatches(rule, host) || !pathMatches(rule.path, path)) continue;
			const exact = !rule.wildcard;
			const better =
				best === null ||
				(exact && !best.exact) ||
				(exact === best.exact && rule.path.length > best.match.rule.path.length);
			if (better) best = { match: { target, rule }, exact };
		}
	}
	return best?.match ?? null;
}

type Bucket = { tokens: number; at: number };

class TokenBuckets {
	private readonly buckets = new Map<string, Bucket>();

	constructor(
		private readonly burst: number,
		private readonly refillPerSec: number,
		private readonly clock: Clock,
	) {}

	take(key: string): boolean {
		const now = this.clock.now();
		const bucket = this.buckets.get(key) ?? { tokens: this.burst, at: now };
		bucket.tokens = Math.min(
			this.burst,
			bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * this.refillPerSec,
		);
		bucket.at = now;
		const allowed = bucket.tokens >= 1;
		if (allowed) bucket.tokens -= 1;
		this.buckets.set(key, bucket);
		return allowed;
	}

	/** Forget keys that are full again, so the map follows the hosts that are in use. */
	prune(): void {
		const now = this.clock.now();
		for (const [key, bucket] of this.buckets) {
			const tokens = bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * this.refillPerSec;
			if (tokens >= this.burst) this.buckets.delete(key);
		}
	}
}

const PAGE_STYLE =
	"body{margin:0;min-height:100vh;display:grid;place-items:center;background:#000;color:#e8e8ea;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.25rem;font-weight:600;margin:1.5rem 0 .5rem}p{margin:.25rem 0;color:#9a9aa3}.dot{width:.75rem;height:.75rem;border-radius:50%;background:#6ea8fe;margin:0 auto;animation:p 1.2s ease-in-out infinite}@keyframes p{0%,100%{opacity:.25}50%{opacity:1}}small{display:block;margin-top:2rem;color:#5d5d66}@media (prefers-reduced-motion:reduce){.dot{animation:none}}";

const escapeHtml = (text: string): string =>
	text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page a visitor sees while a service wakes (or could not be woken in time). It refreshes itself. */
export function wakingPage(host: string, failed: boolean): string {
	const title = failed ? "This service could not wake up" : "Waking this service up";
	const body = failed
		? "Something stopped it from starting. The page will keep trying."
		: "It was asleep because nobody had used it for a while. This takes a few seconds.";
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3"><meta name="robots" content="noindex"><title>${title}</title><style>${PAGE_STYLE}</style></head><body><main><div class="dot" role="status" aria-label="Loading"></div><h1>${title}</h1><p>${escapeHtml(host)}</p><p>${body}</p><small>Berth</small></main></body></html>`;
}

type WakeResult = { ok: true } | { ok: false; error: string };

/**
 * The node's waker: a small HTTP server the edge proxy sends requests to for hosts whose workload sleeps. It wakes the
 * workload through the runtime (the same path `workload.scale` uses), holds the request until the workload serves or
 * the workload's wake timeout passes, then forwards the request to the node's own edge proxy, which by then routes to
 * the replicas. It never forwards anywhere else, and only for a host a sleeping workload of this node claims.
 */
export class Waker {
	private server: Server | null = null;
	private readonly limits: WakerLimits;
	private readonly perHost: TokenBuckets;
	private readonly unknown: TokenBuckets;
	private readonly wakes = new Map<string, Promise<WakeResult>>();
	private readonly stopping = new AbortController();
	private targets: { list: SleepTarget[]; at: number } | null = null;
	private refreshing: Promise<SleepTarget[]> | null = null;
	private edge: EdgeEndpoint | null = null;
	private active = 0;
	private pruner: NodeJS.Timeout | undefined;

	constructor(private readonly deps: WakerDeps) {
		this.limits = { ...DEFAULT_WAKER_LIMITS, ...deps.limits };
		this.perHost = new TokenBuckets(this.limits.burst, this.limits.refillPerSec, deps.clock);
		this.unknown = new TokenBuckets(
			this.limits.unknownBurst,
			this.limits.unknownRefillPerSec,
			deps.clock,
		);
	}

	get listening(): boolean {
		return this.server?.listening === true;
	}

	/** Bind `host:port` (never a wildcard address) and start answering. Resolves with the port actually bound. */
	listen(host: string, port: number): Promise<number> {
		if (host === "0.0.0.0" || host === "::" || host === "") {
			return Promise.reject(new Error("The waker is never bound to all interfaces."));
		}
		const server = createServer(
			{ maxHeaderSize: 16 * 1024, requestTimeout: this.limits.upstreamTimeoutMs },
			(req, res) => void this.handle(req, res),
		);
		server.headersTimeout = 15_000;
		server.keepAliveTimeout = 5_000;
		// The waker never tunnels a protocol switch: an upgrade only wakes the service and is told to retry.
		server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
			void this.refuseUpgrade(req, socket);
		});
		server.on("clientError", (_err, socket) => socket.destroy());
		this.server = server;
		this.pruner = setInterval(() => {
			this.perHost.prune();
			this.unknown.prune();
		}, 60_000);
		this.pruner.unref();
		const bound = Promise.withResolvers<number>();
		server.once("error", bound.reject);
		server.listen(port, host, () => {
			server.off("error", bound.reject);
			const address = server.address();
			bound.resolve(typeof address === "object" && address !== null ? address.port : port);
		});
		return bound.promise;
	}

	async close(): Promise<void> {
		this.stopping.abort();
		clearInterval(this.pruner);
		const server = this.server;
		this.server = null;
		if (!server) return;
		server.closeAllConnections();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
	}

	private async refuseUpgrade(req: IncomingMessage, socket: Duplex): Promise<void> {
		// A client that wants a WebSocket of a sleeping service starts the wake; its retry finds the service up.
		const host = hostOf(req.headers.host);
		const path = (req.url ?? "/").split("?", 1)[0] ?? "/";
		const matched = host === null ? null : await this.resolve(host, path);
		if (!matched) {
			socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		if (this.perHost.take(`${matched.target.ref.workloadId}:${matched.rule.host}`)) {
			void this.startWake(matched.target);
		}
		socket.end(
			"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
		);
	}

	private async targetsNow(forceRefresh: boolean): Promise<SleepTarget[]> {
		const known = this.targets;
		if (known !== null) {
			const age = this.deps.clock.now() - known.at;
			if (!forceRefresh && age < this.limits.targetsTtlMs) return known.list;
			if (forceRefresh && age < this.limits.missRefreshMs) return known.list;
		}
		this.refreshing ??= this.deps.sleep
			.sleepers()
			.then((list) => {
				this.targets = { list, at: this.deps.clock.now() };
				return list;
			})
			.finally(() => {
				this.refreshing = null;
			});
		return this.refreshing;
	}

	private async resolve(host: string, path: string): Promise<MatchedSleeper | null> {
		const known = matchSleeper(await this.targetsNow(false), host, path);
		if (known) return known;
		// An unknown host may belong to a workload that went to sleep a moment ago: look again, rate limited.
		return matchSleeper(await this.targetsNow(true), host, path);
	}

	private startWake(target: SleepTarget): Promise<WakeResult> {
		const id = target.ref.workloadId;
		const running = this.wakes.get(id);
		if (running) return running;
		const wake = this.deps.sleep
			.wake(target.ref, { onProgress: () => undefined, signal: this.stopping.signal })
			.then(
				(status): WakeResult => {
					this.deps.onWoke?.(status);
					return { ok: true };
				},
				(err: unknown): WakeResult => {
					log.warn({ workloadId: id, err: errorMessage(err) }, "waking a workload failed");
					return { ok: false, error: errorMessage(err) };
				},
			)
			.finally(() => this.wakes.delete(id));
		this.wakes.set(id, wake);
		return wake;
	}

	private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (this.active >= this.limits.maxConcurrent) {
			this.reply(res, 503, "text/plain", "The waker is busy. Try again shortly.", {
				"retry-after": "2",
			});
			return;
		}
		this.active++;
		res.on("close", () => {
			this.active--;
		});
		try {
			await this.serve(req, res);
		} catch (err) {
			log.warn({ err: errorMessage(err) }, "the waker failed to serve a request");
			if (!res.headersSent) this.reply(res, 502, "text/plain", "Bad gateway");
			else res.destroy();
		}
	}

	private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.headers[WAKER_HOP_HEADER] !== undefined) {
			this.reply(res, 508, "text/plain", "Loop detected", { [WAKER_LOOP_HEADER]: "1" });
			return;
		}
		const path = req.url ?? "";
		// Origin-form only: an absolute URL or a CONNECT target would turn the waker into a general proxy.
		if (!path.startsWith("/") || path.startsWith("//") || req.method === "CONNECT") {
			this.reply(res, 400, "text/plain", "Bad request");
			return;
		}
		const host = hostOf(req.headers.host);
		if (host === null) {
			this.reply(res, 400, "text/plain", "Bad request");
			return;
		}
		const matched = await this.resolve(host, path.split("?", 1)[0] ?? "/");
		if (!matched) {
			if (this.unknown.take("unknown")) this.reply(res, 404, "text/plain", "Not found");
			else this.reply(res, 429, "text/plain", "Too many requests", { "retry-after": "5" });
			return;
		}
		const { target, rule } = matched;
		if (!this.perHost.take(`${target.ref.workloadId}:${rule.host}`)) {
			this.reply(res, 429, "text/plain", "Too many requests", { "retry-after": "2" });
			return;
		}
		const declared = Number(req.headers["content-length"] ?? "0");
		if (Number.isFinite(declared) && declared > this.limits.maxBodyBytes) {
			this.reply(
				res,
				413,
				"text/plain",
				"The request is too large to hold while the service wakes.",
			);
			return;
		}
		const wake = this.startWake(target);
		const timer = Promise.withResolvers<null>();
		const timeoutId = setTimeout(() => timer.resolve(null), target.wakeTimeoutSec * 1000);
		timeoutId.unref();
		const waited = await Promise.race([wake, timer.promise]);
		clearTimeout(timeoutId);
		if (waited === null || !waited.ok) {
			this.reply(res, 503, "text/html; charset=utf-8", wakingPage(host, waited !== null), {
				"retry-after": "3",
			});
			return;
		}
		if (res.destroyed) return;
		await this.forward(req, res, host, rule.https);
	}

	private reply(
		res: ServerResponse,
		status: number,
		type: string,
		body: string,
		headers: Record<string, string> = {},
	): void {
		res.writeHead(status, {
			"content-type": type,
			"content-length": Buffer.byteLength(body),
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			connection: "close",
			...headers,
		});
		res.end(body);
	}

	/** Send the request to this node's edge proxy, which now routes the host to the awake replicas. */
	private async forward(
		req: IncomingMessage,
		res: ServerResponse,
		host: string,
		secure: boolean,
	): Promise<void> {
		this.edge ??= await this.deps.sleep.edge();
		const edge = this.edge;
		const incomingFor = req.headers["x-forwarded-for"];
		const forwardedFor = [req.socket.remoteAddress, incomingFor]
			.filter((v): v is string => v !== undefined && v !== "")
			.reverse()
			.join(", ");
		const incomingProto = req.headers["x-forwarded-proto"];
		const proto =
			incomingProto === "http" || incomingProto === "https"
				? incomingProto
				: secure
					? "https"
					: "http";
		const headers: OutgoingHttpHeaders = {
			...stripHopByHop(req.headers),
			host: req.headers.host ?? host,
			"x-forwarded-host": host,
			"x-forwarded-proto": proto,
			[WAKER_HOP_HEADER]: "1",
		};
		if (forwardedFor !== "") headers["x-forwarded-for"] = forwardedFor;

		const options = {
			host: edge.host,
			port: secure ? edge.httpsPort : edge.httpPort,
			method: req.method,
			path: req.url,
			headers,
			timeout: this.limits.upstreamTimeoutMs,
		};
		const body = await this.readBody(req);
		if (body === null) {
			this.reply(
				res,
				413,
				"text/plain",
				"The request is too large to hold while the service wakes.",
			);
			return;
		}
		// The proxy reloads its routes a moment after the workload is up. Until then it sends the host back to the
		// waker, which answers with the loop header; the service never saw the request, so it is safe to send again.
		for (let attempt = 0; ; attempt++) {
			let up: IncomingMessage;
			try {
				up = await this.sendToEdge(options, secure, host, body);
			} catch (err) {
				log.warn({ host, err: errorMessage(err) }, "forwarding to the edge proxy failed");
				if (!res.headersSent) this.reply(res, 502, "text/plain", "Bad gateway");
				else res.destroy();
				return;
			}
			const stale = up.headers[WAKER_LOOP_HEADER] !== undefined;
			if (stale && attempt < this.limits.staleRouteRetries && !res.destroyed) {
				up.resume();
				await sleepMs(this.limits.staleRouteDelayMs);
				continue;
			}
			await this.relay(up, res);
			return;
		}
	}

	/** The whole request body, or null when it is over the limit. */
	private readBody(req: IncomingMessage): Promise<Buffer | null> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let received = 0;
			req.on("data", (chunk: Buffer) => {
				received += chunk.length;
				if (received > this.limits.maxBodyBytes) {
					chunks.length = 0;
					req.removeAllListeners("data");
					req.resume();
					resolve(null);
					return;
				}
				chunks.push(chunk);
			});
			req.on("end", () => resolve(Buffer.concat(chunks)));
			req.on("error", reject);
		});
	}

	private sendToEdge(
		options: {
			host: string;
			port: number;
			method: string | undefined;
			path: string | undefined;
			headers: OutgoingHttpHeaders;
			timeout: number;
		},
		secure: boolean,
		host: string,
		body: Buffer,
	): Promise<IncomingMessage> {
		return new Promise((resolve, reject) => {
			const upstream = secure
				? // The destination is this machine's own proxy on a fixed socket; the certificate it presents for the
					// host may not exist yet (ACME runs later), and nothing else is ever dialled this way.
					httpsRequest({ ...options, servername: host, rejectUnauthorized: false })
				: httpRequest(options);
			upstream.on("timeout", () =>
				upstream.destroy(new Error("the service did not answer in time")),
			);
			upstream.on("error", reject);
			upstream.on("response", resolve);
			upstream.end(body);
		});
	}

	private async relay(up: IncomingMessage, res: ServerResponse): Promise<void> {
		const done = Promise.withResolvers<void>();
		res.writeHead(up.statusCode ?? 502, up.statusMessage, stripHopByHop(up.headers));
		up.pipe(res);
		up.on("error", () => res.destroy());
		res.on("close", () => {
			up.destroy();
			done.resolve();
		});
		up.on("end", done.resolve);
		await done.promise;
	}
}
