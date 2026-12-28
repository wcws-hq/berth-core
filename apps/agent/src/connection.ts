import { performance } from "node:perf_hooks";
import { getLogger } from "@wcws/logger";
import {
	AGENT_ROUTES,
	AGENT_SUBPROTOCOL,
	type AgentHeartbeat,
	type AgentHello,
	type AgentMessage,
	AppError,
	MAX_FRAME_BYTES,
} from "@wcws/shared";
import WebSocket from "ws";
import type { Transport } from "./transport";
import { errorMessage, sleep } from "./util";

const log = getLogger("agent.connection");

/** Droppable frames (build logs, progress events) are discarded beyond this much unsent data. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const CLOSE_GRACE_MS = 2_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const ABORTED: AbortSignal = AbortSignal.abort();

export type BackoffOptions = { baseMs: number; capMs: number; stableMs: number };

type LinkHandler = {
	/** Called after `hello` has been written. */
	onLinkUp(): void;
	onFrame(raw: string): void;
	onLinkDown(): void;
};

export type ConnectionOptions = {
	/** Full wss URL including the connect path. */
	url: string;
	/** Read on every connection attempt. */
	tls: () => { cert: string; key: string; ca: string };
	buildHello(): Promise<AgentHello>;
	buildHeartbeat(): Promise<AgentHeartbeat>;
	handler: LinkHandler;
	heartbeatIntervalMs: number;
	backoff: BackoffOptions;
	random: () => number;
};

type Link = { ws: WebSocket; abort: AbortController };

/** Exponential backoff with "equal jitter": half the delay is fixed, half is random. */
export function backoffDelay(attempt: number, opts: BackoffOptions, random: () => number): number {
	const exp = Math.min(opts.capMs, opts.baseMs * 2 ** Math.max(0, attempt - 1));
	return Math.round(exp / 2 + random() * (exp / 2));
}

/** `gatewayUrl` with one of the agent routes appended, using the given TLS scheme. */
function routeUrl(gatewayUrl: string, route: string, scheme: "wss:" | "https:"): string {
	const url = new URL(gatewayUrl);
	if (url.protocol === "https:" || url.protocol === "wss:") url.protocol = scheme;
	if (url.protocol !== scheme)
		throw new AppError("BAD_REQUEST", "The gateway URL must use https or wss.");
	url.pathname = `${url.pathname.replace(/\/+$/, "")}${route}`;
	url.search = "";
	url.hash = "";
	return url.toString();
}

export function connectUrl(gatewayUrl: string): string {
	return routeUrl(gatewayUrl, AGENT_ROUTES.connect, "wss:");
}

/** Where a node downloads an uploaded source: the gateway's upload route for one grant. */
export function uploadUrl(gatewayUrl: string, grantId: string): string {
	return routeUrl(gatewayUrl, `${AGENT_ROUTES.upload}/${encodeURIComponent(grantId)}`, "https:");
}

/** Where a node downloads an uploaded database dump: the gateway's dump route for one grant. */
export function dumpUrl(gatewayUrl: string, grantId: string): string {
	return routeUrl(gatewayUrl, `${AGENT_ROUTES.dump}/${encodeURIComponent(grantId)}`, "https:");
}

/** Where a node downloads one file of a release (`release.json`, `release.json.sig` or `artifact`) for one grant. */
export function updateUrl(gatewayUrl: string, grantId: string, file: string): string {
	return routeUrl(
		gatewayUrl,
		`${AGENT_ROUTES.update}/${encodeURIComponent(grantId)}/${encodeURIComponent(file)}`,
		"https:",
	);
}

/** Owns the socket: mutual TLS connect, hello, heartbeats, and reconnect with backoff. */
export class ConnectionManager implements Transport {
	private link: Link | null = null;
	private current: WebSocket | null = null;
	private stopping = false;
	private readonly stopController = new AbortController();
	private running: Promise<void> | null = null;

	constructor(private readonly opts: ConnectionOptions) {}

	get linkSignal(): AbortSignal {
		return this.link?.abort.signal ?? ABORTED;
	}

	get connected(): boolean {
		return this.link?.ws.readyState === WebSocket.OPEN;
	}

	/** Runs until `stop()`. Never rejects: connection trouble is logged and retried. */
	start(): Promise<void> {
		this.running ??= this.loop();
		return this.running;
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.stopController.abort();
		const ws = this.current;
		if (ws) {
			const closeTimer = setTimeout(() => ws.terminate(), CLOSE_GRACE_MS);
			if (ws.readyState === WebSocket.OPEN) ws.close(1001, "agent shutting down");
			else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
			await this.running;
			clearTimeout(closeTimer);
			return;
		}
		await this.running;
	}

	send(message: AgentMessage): Promise<void> {
		const link = this.link;
		if (!link || link.ws.readyState !== WebSocket.OPEN) {
			return Promise.reject(new AppError("AGENT_OFFLINE", "Not connected to the control plane."));
		}
		const data = JSON.stringify(message);
		if (Buffer.byteLength(data) > MAX_FRAME_BYTES) {
			return Promise.reject(new AppError("INTERNAL", "Outgoing frame exceeds the protocol limit."));
		}
		return new Promise((resolve, reject) => {
			link.ws.send(data, (err) => (err ? reject(err) : resolve()));
		});
	}

	sendDroppable(message: AgentMessage): void {
		const link = this.link;
		if (!link || link.ws.readyState !== WebSocket.OPEN) return;
		if (link.ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
		const data = JSON.stringify(message);
		if (Buffer.byteLength(data) > MAX_FRAME_BYTES) return;
		link.ws.send(data, (err) => {
			if (err) log.debug({ err: err.message }, "droppable frame not sent");
		});
	}

	private async loop(): Promise<void> {
		let attempt = 0;
		while (!this.stopping) {
			const { stable } = await this.connectOnce();
			if (this.stopping) break;
			attempt = stable ? 1 : attempt + 1;
			const delayMs = backoffDelay(attempt, this.opts.backoff, this.opts.random);
			log.warn({ attempt, delayMs }, "not connected to the control plane; retrying");
			await sleep(delayMs, this.stopController.signal);
		}
	}

	private async connectOnce(): Promise<{ stable: boolean }> {
		let hello: AgentHello;
		try {
			hello = await this.opts.buildHello();
		} catch (e) {
			log.error(
				{ err: errorMessage(e) },
				"cannot describe this node (is the container engine reachable?)",
			);
			return { stable: false };
		}
		if (this.stopping) return { stable: false };

		const tls = this.opts.tls();
		return new Promise((resolve) => {
			const ws = new WebSocket(this.opts.url, AGENT_SUBPROTOCOL, {
				cert: tls.cert,
				key: tls.key,
				ca: tls.ca,
				rejectUnauthorized: true,
				minVersion: "TLSv1.2",
				maxPayload: MAX_FRAME_BYTES,
				handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
				perMessageDeflate: false,
			});
			const link: Link = { ws, abort: new AbortController() };
			this.current = ws;
			let openedAt: number | null = null;
			let lastPong = performance.now();
			let heartbeatTimer: NodeJS.Timeout | undefined;
			let heartbeatBusy = false;

			const heartbeat = async (): Promise<void> => {
				if (heartbeatBusy || ws.readyState !== WebSocket.OPEN) return;
				if (performance.now() - lastPong > this.opts.heartbeatIntervalMs * 3 + 5_000) {
					log.warn("control plane stopped answering pings; dropping the connection");
					ws.terminate();
					return;
				}
				heartbeatBusy = true;
				try {
					ws.ping();
					await this.send(await this.opts.buildHeartbeat());
				} catch (e) {
					log.warn({ err: errorMessage(e) }, "heartbeat failed");
				} finally {
					heartbeatBusy = false;
				}
			};

			ws.once("open", () => {
				if (this.stopping) {
					ws.close(1001, "agent shutting down");
					return;
				}
				if (ws.protocol !== AGENT_SUBPROTOCOL) {
					log.error({ protocol: ws.protocol }, "gateway did not negotiate the agent subprotocol");
					ws.close(1002, "subprotocol");
					return;
				}
				openedAt = performance.now();
				lastPong = openedAt;
				this.link = link;
				log.info({ url: this.opts.url }, "connected to the control plane");
				ws.send(JSON.stringify(hello), (err) => {
					if (err) log.warn({ err: err.message }, "could not send hello");
				});
				this.opts.handler.onLinkUp();
				void heartbeat();
				heartbeatTimer = setInterval(() => void heartbeat(), this.opts.heartbeatIntervalMs);
				heartbeatTimer.unref();
			});
			ws.on("pong", () => {
				lastPong = performance.now();
			});
			ws.on("message", (data, isBinary) => {
				if (isBinary) {
					log.warn("dropping a binary frame; the protocol is JSON text");
					return;
				}
				this.opts.handler.onFrame(data.toString());
			});
			ws.on("error", (e) => {
				log.warn({ err: errorMessage(e) }, "connection error");
			});
			ws.once("close", (code) => {
				clearInterval(heartbeatTimer);
				if (this.current === ws) this.current = null;
				const wasLink = this.link === link;
				if (wasLink) this.link = null;
				link.abort.abort();
				if (wasLink) this.opts.handler.onLinkDown();
				const upMs = openedAt === null ? 0 : performance.now() - openedAt;
				log.info({ code, upMs: Math.round(upMs) }, "connection closed");
				resolve({ stable: upMs >= this.opts.backoff.stableMs });
			});
		});
	}
}
