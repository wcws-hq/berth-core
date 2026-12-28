import { X509Certificate } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { TLSSocket } from "node:tls";
import {
	agentIdFromCertificate,
	certificateIsSignedBy,
	certSha256Fingerprint,
	sha256Hex,
} from "@wcws/crypto";
import { node } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AGENT_ROUTES,
	AGENT_SUBPROTOCOL,
	type AgentHeartbeat,
	type AgentMessage,
	AgentMessageSchema,
	EnrollRequestSchema,
	MAX_FRAME_BYTES,
} from "@wcws/shared";
import { eq } from "drizzle-orm";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import type { Deps } from "../../deps";
import { publishPlatformEvent } from "../../events";
import { consumeDumpGrant, dumpFilePath } from "../database/dump-store";
import { type IngestOptions, MetricsIngestor, startRetention } from "../metrics/ingest";
import {
	gatewayConfigFor,
	prepareIsCurrent,
	prepareNode,
	recordHello,
	recordOffline,
	touchLastSeen,
} from "../node/service";
import {
	type RequestIngestOptions,
	RequestIngestor,
	startRequestsRetention,
} from "../requests/ingest";
import { consumeAgentUpdateGrant } from "../updates/agents";
import { consumeUploadGrant, uploadFilePath } from "../upload/service";
import type { GatewayConfig } from "./config";
import { EnrollRejected, enrollNode } from "./enroll";
import {
	AgentHubImpl,
	type AgentLink,
	type GatewayHub,
	type HubLimits,
	type HubSession,
	installHub,
} from "./hub";
import { WorkloadOwnership } from "./ownership";
import { ensurePki, type Pki } from "./pki";

const log = getLogger("gateway");

const MAX_ENROLL_BODY_BYTES = 16 * 1024;
/** Frames waiting to be handled at which an agent's socket is not read any further until they are. */
const PAUSE_QUEUED_FRAMES = 500;
/**
 * Frames waiting to be handled at which the connection is closed. A paused socket delivers at most what it had
 * already read, so only a peer that does not obey flow control gets here.
 */
const MAX_QUEUED_FRAMES = 5000;
/** Shortest time an agent's socket stays unread once it is slowed down. */
const SLOW_DOWN_MIN_MS = 20;
/** A slowed-down agent is logged at most this often. */
const SLOW_DOWN_LOG_EVERY_MS = 60_000;
const PKI_REFRESH_MS = 24 * 60 * 60 * 1000;
const WS_POLICY = 1008;

const UPLOAD_PATH_RE = new RegExp(`^${AGENT_ROUTES.upload}/([A-Za-z0-9_-]{16,128})$`);
const DUMP_PATH_RE = new RegExp(`^${AGENT_ROUTES.dump}/([A-Za-z0-9_-]{16,128})$`);
const UPDATE_PATH_RE = new RegExp(
	`^${AGENT_ROUTES.update}/([A-Za-z0-9_-]{16,128})/(release\\.json|release\\.json\\.sig|artifact)$`,
);

/** Size of a regular file, or null when it is missing or something else. */
async function fileSize(path: string): Promise<number | null> {
	const info = await stat(path).catch(() => null);
	return info?.isFile() ? info.size : null;
}

export type GatewayOptions = {
	/** Replaces fields of the config derived from the environment (tests use port 0). */
	config?: Partial<GatewayConfig>;
	helloTimeoutMs?: number;
	pingIntervalMs?: number;
	/**
	 * Sustained inbound frames per second that are read from one agent, with one second of burst. An agent that sends
	 * faster is read more slowly; it is never disconnected for it.
	 */
	maxFramesPerSecond?: number;
	hub?: Partial<HubLimits>;
	metrics?: IngestOptions;
	requests?: RequestIngestOptions;
	/** Enroll requests per IP per minute. */
	enrollPerMinute?: number;
	/** Source downloads per IP per minute. */
	uploadPerMinute?: number;
	/** Connect attempts per IP per minute. */
	connectPerMinute?: number;
};

export type RunningGateway = {
	hub: GatewayHub;
	/** Port actually bound (differs from the configured one when that was 0). */
	port: number;
	/** SHA-256 of the CA certificate that agents pin. */
	caSha256: string;
	metrics: MetricsIngestor;
	requests: RequestIngestor;
	close(): Promise<void>;
};

type NodeRef = typeof node.$inferSelect;

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(payload),
		"cache-control": "no-store",
	});
	res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > maxBytes) return null;
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

function peerCertificate(socket: TLSSocket): X509Certificate | null {
	const raw = socket.getPeerCertificate(false).raw;
	return raw ? new X509Certificate(raw) : null;
}

/** Used over total as a percentage, or null when either figure is missing or the total is empty. */
function percentOf(used: number | undefined, total: number | undefined): number | null {
	if (used === undefined || total === undefined || total <= 0) return null;
	return Math.min(100, (used / total) * 100);
}

/**
 * Start the agent gateway: instance PKI, the TLS listener with enrollment and the mTLS agent
 * socket, the hub other modules use, and the metrics pipeline. Installs the hub globally.
 */
export async function startGateway(deps: Deps, opts: GatewayOptions = {}): Promise<RunningGateway> {
	const config: GatewayConfig = { ...gatewayConfigFor(deps.config), ...opts.config };
	const helloTimeoutMs = opts.helloTimeoutMs ?? 10_000;
	const pingIntervalMs = opts.pingIntervalMs ?? 15_000;
	// One line of job output is one frame, and a build or a database restore prints thousands of lines in a second.
	const maxFramesPerSecond = opts.maxFramesPerSecond ?? 2000;
	const { db } = deps;

	let pki = await ensurePki(db, deps.keyring, config.hosts);
	const hub = new AgentHubImpl(pki.signingPrivateKeyPem, opts.hub);
	hub.onWorkloadStatus((nodeId, status) =>
		publishPlatformEvent({
			kind: "workload.status",
			nodeId,
			serviceId: status.workloadId,
			phase: status.phase,
			message: status.message ?? null,
			at: new Date().toISOString(),
		}),
	);
	const metrics = new MetricsIngestor(db, opts.metrics);
	metrics.start();
	const stopRetention = startRetention(db, config.metricsRetentionHours);
	const requests = new RequestIngestor(db, opts.requests);
	requests.start();
	const stopRequestRetention = startRequestsRetention(db);

	// Sockets did not survive a restart: nothing is online until its agent reconnects.
	await db.update(node).set({ status: "offline" }).where(eq(node.status, "online"));

	const chain = (p: Pki): string => [p.server.certPem, p.caCertPem].join("\n");
	const server: Server = createServer({
		key: pki.server.keyPem,
		// One string: the leaf followed by the CA, so agents can pin the CA from the handshake.
		cert: chain(pki),
		ca: pki.caCertPem,
		requestCert: true,
		rejectUnauthorized: false,
		minVersion: "TLSv1.2",
	});
	server.requestTimeout = 30_000;
	server.headersTimeout = 15_000;

	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: MAX_FRAME_BYTES,
		perMessageDeflate: false,
		handleProtocols: (protocols) => (protocols.has(AGENT_SUBPROTOCOL) ? AGENT_SUBPROTOCOL : false),
	});
	const sockets = new Set<WebSocket>();
	const offlineWrites = new Set<Promise<void>>();
	const rate = (name: string, ip: string, max: number): boolean =>
		deps.limiter.hit(`gateway.${name}:${ip}`, { max, windowSec: 60 }).ok;

	server.on("request", (req, res) => {
		const ip = req.socket.remoteAddress ?? "unknown";
		handleRequest(req, res, ip).catch((err: unknown) => {
			log.error({ err, ip }, "gateway request failed");
			if (!res.headersSent) sendJson(res, 500, { message: "Internal error." });
		});
	});

	async function handleRequest(
		req: IncomingMessage,
		res: ServerResponse,
		ip: string,
	): Promise<void> {
		const path = new URL(req.url ?? "/", "https://gateway.invalid").pathname;
		const grantId = UPLOAD_PATH_RE.exec(path)?.[1];
		if (grantId) {
			await serveGranted(req, res, ip, "uploaded source", async (nodeId) => {
				const stored = await consumeUploadGrant(db, grantId, nodeId);
				return stored && { ...stored, path: uploadFilePath(deps.config, stored.id) };
			});
			return;
		}
		const dumpGrantId = DUMP_PATH_RE.exec(path)?.[1];
		if (dumpGrantId) {
			await serveGranted(req, res, ip, "database dump", async (nodeId) => {
				const stored = await consumeDumpGrant(db, dumpGrantId, nodeId);
				return stored?.sha256
					? { ...stored, sha256: stored.sha256, path: dumpFilePath(deps.config, stored.id) }
					: null;
			});
			return;
		}
		const update = UPDATE_PATH_RE.exec(path);
		if (update?.[1] && update[2]) {
			await handleUpdateFile(req, res, ip, update[1], update[2]);
			return;
		}
		if (path !== AGENT_ROUTES.enroll) {
			sendJson(res, 404, { message: "Not found." });
			return;
		}
		if (req.method !== "POST") {
			sendJson(res, 405, { message: "Method not allowed." });
			return;
		}
		if (!rate("enroll", ip, opts.enrollPerMinute ?? 10)) {
			log.warn({ ip }, "enroll rate limit hit");
			sendJson(res, 429, { message: "Too many attempts. Try again in a minute." });
			return;
		}
		const body = await readBody(req, MAX_ENROLL_BODY_BYTES);
		if (!body) {
			sendJson(res, 413, { message: "Request too large." });
			return;
		}
		let json: unknown;
		try {
			json = JSON.parse(body.toString("utf8"));
		} catch {
			sendJson(res, 400, { message: "The request body is not valid JSON." });
			return;
		}
		const parsed = EnrollRequestSchema.safeParse(json);
		if (!parsed.success) {
			sendJson(res, 400, { message: "The enrollment request is malformed." });
			return;
		}
		try {
			const response = await enrollNode({ deps, pki, gatewayUrl: config.url, ip }, parsed.data);
			sendJson(res, 200, response);
		} catch (err) {
			if (err instanceof EnrollRejected) {
				log.warn({ ip, status: err.status }, "enrollment refused");
				sendJson(res, err.status, { message: err.message });
				return;
			}
			throw err;
		}
	}

	function reject(socket: Duplex, status: number, text: string): void {
		socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
		socket.destroy();
	}

	server.on("upgrade", (req, socket, head) => {
		authorizeUpgrade(req, socket as TLSSocket)
			.then((row) => {
				if (!row) return;
				wss.handleUpgrade(req, socket, head, (ws) =>
					onConnection(ws, row, (socket as TLSSocket).remoteAddress),
				);
			})
			.catch((err: unknown) => {
				log.error({ err }, "agent upgrade failed");
				reject(socket, 500, "Internal Server Error");
			});
	});

	type Peer = { row: NodeRef } | { status: 401 | 403 };

	/** The node behind a connection's client certificate: CA-signed, known, not revoked, fingerprint pinned. */
	async function identifyPeer(socket: TLSSocket, ip: string): Promise<Peer> {
		const cert = socket.authorized ? peerCertificate(socket) : null;
		if (!cert) {
			log.warn(
				{ ip, reason: socket.authorizationError },
				"agent connection without a valid client certificate",
			);
			return { status: 401 };
		}
		const certPem = cert.toString();
		const agentId = (await certificateIsSignedBy(certPem, pki.caCertPem))
			? agentIdFromCertificate(certPem)
			: null;
		if (!agentId) {
			log.warn({ ip }, "agent certificate is not ours or carries no agent id");
			return { status: 401 };
		}
		const row = (await db.select().from(node).where(eq(node.id, agentId)).limit(1))[0];
		if (
			!row ||
			row.revokedAt ||
			(row.certFingerprint && row.certFingerprint !== sha256Hex(cert.raw))
		) {
			log.warn(
				{ ip, nodeId: agentId, known: Boolean(row), revoked: Boolean(row?.revokedAt) },
				"agent connection refused",
			);
			return { status: 403 };
		}
		return { row };
	}

	/** A stored file a grant lets one node download, with the size and digest its row recorded. */
	type GrantedFile = { id: string; path: string; sizeBytes: number; sha256: string };

	/**
	 * `GET /agent/upload/<grantId>` and `GET /agent/dump/<grantId>`: streams an uploaded source to the build node, or
	 * an uploaded database dump to the database's node, that the grant was issued for. Needs the node's mTLS identity
	 * and a live grant issued for exactly that node (`consume` spends one download of it); every refusal looks the
	 * same, so a guessed or stolen grant id tells nothing and is useless to any other node.
	 */
	async function serveGranted(
		req: IncomingMessage,
		res: ServerResponse,
		ip: string,
		what: string,
		consume: (nodeId: string) => Promise<GrantedFile | null>,
	): Promise<void> {
		if (req.method !== "GET") {
			sendJson(res, 405, { message: "Method not allowed." });
			return;
		}
		if (!rate("upload", ip, opts.uploadPerMinute ?? 120)) {
			log.warn({ ip, what }, "download rate limit hit");
			sendJson(res, 429, { message: "Too many requests. Try again in a minute." });
			return;
		}
		const peer = await identifyPeer(req.socket as TLSSocket, ip);
		if ("status" in peer) {
			sendJson(res, peer.status, { message: "Not allowed." });
			return;
		}
		const stored = await consume(peer.row.id);
		const size = stored ? await fileSize(stored.path) : null;
		if (!stored || size === null || size !== stored.sizeBytes) {
			log.warn({ ip, nodeId: peer.row.id, what, found: Boolean(stored) }, "download refused");
			sendJson(res, 404, { message: "Not found." });
			return;
		}
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-length": size,
			"cache-control": "no-store",
			"x-wcws-sha256": stored.sha256,
		});
		log.info({ nodeId: peer.row.id, id: stored.id, size }, `serving a ${what}`);
		await pipeline(createReadStream(stored.path), res).catch((err: unknown) =>
			log.warn(
				{ nodeId: peer.row.id, what, err: err instanceof Error ? err.message : String(err) },
				"download interrupted",
			),
		);
	}

	/**
	 * `GET /agent/update/<grantId>/<release.json|release.json.sig|artifact>`: streams one file of a verified release to
	 * the node the grant was issued for. Same rules as the upload download: mutual TLS identity, a live grant bound to
	 * that node, every refusal alike. The node still verifies the signature and digests itself.
	 */
	async function handleUpdateFile(
		req: IncomingMessage,
		res: ServerResponse,
		ip: string,
		grantId: string,
		name: string,
	): Promise<void> {
		if (req.method !== "GET") {
			sendJson(res, 405, { message: "Method not allowed." });
			return;
		}
		if (!rate("update", ip, opts.uploadPerMinute ?? 120)) {
			log.warn({ ip }, "release download rate limit hit");
			sendJson(res, 429, { message: "Too many requests. Try again in a minute." });
			return;
		}
		const peer = await identifyPeer(req.socket as TLSSocket, ip);
		if ("status" in peer) {
			sendJson(res, peer.status, { message: "Not allowed." });
			return;
		}
		const served = await consumeAgentUpdateGrant(grantId, peer.row.id, name);
		if (!served) {
			log.warn({ ip, nodeId: peer.row.id }, "release download refused");
			sendJson(res, 404, { message: "Not found." });
			return;
		}
		res.writeHead(200, {
			"content-type": "application/octet-stream",
			"content-length": served.size,
			"cache-control": "no-store",
		});
		log.info({ nodeId: peer.row.id, file: name, size: served.size }, "serving a release file");
		await pipeline(createReadStream(served.path), res).catch((err: unknown) =>
			log.warn(
				{ nodeId: peer.row.id, err: err instanceof Error ? err.message : String(err) },
				"release download interrupted",
			),
		);
	}

	/** Every check an agent must pass before the WebSocket is accepted. Returns its node row, or null after replying. */
	async function authorizeUpgrade(
		req: IncomingMessage,
		socket: TLSSocket,
	): Promise<NodeRef | null> {
		const ip = socket.remoteAddress ?? "unknown";
		const path = new URL(req.url ?? "/", "https://gateway.invalid").pathname;
		if (path !== AGENT_ROUTES.connect || req.method !== "GET") {
			reject(socket, 404, "Not Found");
			return null;
		}
		if (!rate("connect", ip, opts.connectPerMinute ?? 120)) {
			log.warn({ ip }, "agent connect rate limit hit");
			reject(socket, 429, "Too Many Requests");
			return null;
		}
		const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
		if (!offered.includes(AGENT_SUBPROTOCOL)) {
			reject(socket, 400, "Bad Request");
			return null;
		}
		const peer = await identifyPeer(socket, ip);
		if ("status" in peer) {
			reject(socket, peer.status, peer.status === 401 ? "Unauthorized" : "Forbidden");
			return null;
		}
		return peer.row;
	}

	function onConnection(ws: WebSocket, row: NodeRef, remoteAddress?: string): void {
		sockets.add(ws);
		const nodeId = row.id;
		let session: HubSession | null = null;
		let alive = true;
		const ownership = new WorkloadOwnership(db, nodeId, row.organizationId);
		// Token bucket: a sustained rate of `maxFramesPerSecond`, with one second of burst. A frame that finds the
		// bucket empty puts it in debt, and the socket is then left unread until the debt is paid (`slowDown`). The
		// agent's own send buffer fills up, it drops log lines it marked droppable, and everything else arrives late
		// but in order. Closing the connection instead would fail every command running on that node, which is what a
		// chatty build or restore must never do.
		let tokens = maxFramesPerSecond;
		let refilledAt = Date.now();
		const refill = (): void => {
			const at = Date.now();
			tokens = Math.min(
				maxFramesPerSecond,
				tokens + ((at - refilledAt) / 1000) * maxFramesPerSecond,
			);
			refilledAt = at;
		};
		let queued = 0;
		let chain: Promise<void> = Promise.resolve();
		let resumeTimer: NodeJS.Timeout | undefined;
		let slowLoggedAt = 0;
		const slowDown = (): void => {
			if (resumeTimer !== undefined) return;
			ws.pause();
			if (Date.now() - slowLoggedAt > SLOW_DOWN_LOG_EVERY_MS) {
				slowLoggedAt = Date.now();
				log.info(
					{ nodeId, maxFramesPerSecond, queued },
					"agent sends faster than the frame limit; reading its connection more slowly",
				);
			}
			const wait = (): void => {
				const owed = Math.ceil(((1 - tokens) / maxFramesPerSecond) * 1000);
				resumeTimer = setTimeout(
					() => {
						resumeTimer = undefined;
						if (ws.readyState !== ws.OPEN) return;
						refill();
						if (tokens < 1 || queued >= PAUSE_QUEUED_FRAMES) return wait();
						ws.resume();
					},
					Math.max(SLOW_DOWN_MIN_MS, owed),
				);
			};
			wait();
		};

		const link: AgentLink = {
			send: (frame) => {
				if (ws.readyState !== ws.OPEN) throw new Error("socket is not open");
				ws.send(frame);
			},
			close: (code, reason) => ws.close(code, reason),
			get bufferedAmount() {
				return ws.bufferedAmount;
			},
		};
		const violation = (reason: string, detail?: Record<string, unknown>): void => {
			log.warn({ nodeId, reason, ...detail }, "closing agent connection");
			ws.close(WS_POLICY, reason);
		};
		const helloTimer = setTimeout(() => violation("hello timeout"), helloTimeoutMs);
		const pinger = setInterval(() => {
			if (!alive) {
				log.warn({ nodeId }, "agent stopped answering pings");
				ws.terminate();
				return;
			}
			alive = false;
			ws.ping();
		}, pingIntervalMs);
		ws.on("pong", () => {
			alive = true;
		});

		const onHello = async (message: Extract<AgentMessage, { type: "hello" }>): Promise<void> => {
			clearTimeout(helloTimer);
			if (message.agentId !== nodeId)
				return violation("hello agent id does not match the certificate");
			const current = (await db.select().from(node).where(eq(node.id, nodeId)).limit(1))[0];
			if (!current || current.revokedAt) return violation("node is not allowed to connect");
			if (message.runtime !== current.runtime) {
				return violation("hello runtime does not match the enrolled node", {
					runtime: message.runtime,
				});
			}
			if (ws.readyState !== ws.OPEN) return;
			session = hub.attach(nodeId, link);
			await recordHello(db, nodeId, message, new Date(), remoteAddress);
			publishPlatformEvent({
				kind: "node.online",
				organizationId: row.organizationId,
				nodeId,
				at: new Date().toISOString(),
			});
			log.info(
				{ nodeId, runtime: message.runtime, version: message.agentVersion },
				"agent connected",
			);
			if (
				message.capabilities.includes("ingress") &&
				!prepareIsCurrent(current.info, config.edge)
			) {
				prepareNode(deps, hub, current).catch((err: unknown) =>
					log.warn(
						{ nodeId, err: err instanceof Error ? err.message : String(err) },
						"automatic node preparation failed",
					),
				);
			}
		};

		const onHeartbeat = (hb: AgentHeartbeat): void => {
			metrics.record({ id: nodeId, organizationId: row.organizationId }, hb);
			publishPlatformEvent({
				kind: "node.metrics",
				organizationId: row.organizationId,
				nodeId,
				cpuPercent: hb.node.cpuPercent,
				memoryPercent: percentOf(hb.node.memoryUsedMiB, hb.node.memoryTotalMiB),
				diskPercent: percentOf(hb.node.diskUsedGiB, hb.node.diskTotalGiB),
				at: new Date().toISOString(),
			});
			touchLastSeen(db, nodeId).catch((err: unknown) =>
				log.warn({ nodeId, err }, "recording last seen failed"),
			);
		};

		const handle = async (raw: RawData, isBinary: boolean): Promise<void> => {
			if (isBinary) return violation("binary frames are not part of the protocol");
			let json: unknown;
			try {
				json = JSON.parse(raw.toString());
			} catch {
				return violation("frame is not JSON");
			}
			const parsed = AgentMessageSchema.safeParse(json);
			if (!parsed.success) {
				return violation("frame failed validation", {
					issues: parsed.error.issues.slice(0, 3).map((i) => i.path.join(".")),
				});
			}
			const message = parsed.data;
			if (!session) {
				if (message.type !== "hello") return violation("expected hello first");
				return onHello(message);
			}
			if (message.type === "hello") return violation("duplicate hello");
			if (message.type === "heartbeat") {
				// Only workloads of services placed on this node are reported on; the rest is dropped.
				const owned = await ownership.owned([
					...message.statuses.map((s) => s.workloadId),
					...message.workloads.map((w) => w.workloadId),
				]);
				const own: AgentHeartbeat = {
					...message,
					statuses: message.statuses.filter((s) => owned.has(s.workloadId)),
					workloads: message.workloads.filter((w) => owned.has(w.workloadId)),
				};
				onHeartbeat(own);
				session.receive(own);
				return;
			}
			if (message.type === "event" && message.event === "access.log") {
				// Not a command's event: it goes straight to the request pipeline, which attributes it by organization.
				const accepted = requests.record(
					{ id: nodeId, organizationId: row.organizationId },
					message.records,
				);
				if (accepted < message.records.length) {
					log.warn(
						{ nodeId, dropped: message.records.length - accepted },
						"request records over the node rate limit",
					);
				}
				return;
			}
			if (message.type === "event" && message.event === "workload.status") {
				if (!(await ownership.owned([message.status.workloadId])).has(message.status.workloadId)) {
					return;
				}
			}
			session.receive(message);
		};

		ws.on("message", (data, isBinary) => {
			if (ws.readyState !== ws.OPEN) return;
			// Any frame proves the agent is there, also while its pong waits behind a backlog of log lines.
			alive = true;
			if (++queued > MAX_QUEUED_FRAMES) return violation("too many unprocessed frames");
			refill();
			tokens -= 1;
			if (tokens < 0 || queued >= PAUSE_QUEUED_FRAMES) slowDown();
			chain = chain
				.then(() => handle(data, isBinary))
				.catch((err: unknown) => {
					log.error({ nodeId, err }, "handling an agent frame failed");
					ws.close(1011, "internal error");
				})
				.finally(() => {
					queued--;
				});
		});
		ws.on("error", (err) => log.warn({ nodeId, err: err.message }, "agent socket error"));
		ws.once("close", (code) => {
			clearTimeout(helloTimer);
			clearTimeout(resumeTimer);
			clearInterval(pinger);
			sockets.delete(ws);
			// Wait for an in-flight hello so a late attach cannot outlive the socket.
			const write = chain
				.then(async () => {
					if (!session?.detach(`closed (${code})`)) return;
					log.info({ nodeId, code }, "agent disconnected");
					await recordOffline(db, nodeId);
					publishPlatformEvent({
						kind: "node.offline",
						organizationId: row.organizationId,
						nodeId,
						at: new Date().toISOString(),
					});
				})
				.catch((err: unknown) => log.warn({ nodeId, err }, "recording disconnect failed"))
				.finally(() => offlineWrites.delete(write));
			offlineWrites.add(write);
		});
	}

	const pkiTimer = setInterval(() => {
		ensurePki(db, deps.keyring, config.hosts)
			.then((next) => {
				if (next.server.certPem === pki.server.certPem) return;
				pki = next;
				server.setSecureContext({ key: next.server.keyPem, cert: chain(next), ca: next.caCertPem });
				log.info("reloaded the renewed gateway certificate");
			})
			.catch((err: unknown) => log.error({ err }, "gateway certificate refresh failed"));
	}, PKI_REFRESH_MS);
	pkiTimer.unref();

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.bind, () => {
			server.off("error", reject);
			resolve();
		});
	});
	installHub(hub);
	const port = (server.address() as AddressInfo).port;
	log.info(
		{ bind: config.bind, port, url: config.url, caSha256: certSha256Fingerprint(pki.caCertPem) },
		"agent gateway listening",
	);

	return {
		hub,
		port,
		caSha256: certSha256Fingerprint(pki.caCertPem),
		metrics,
		requests,
		async close() {
			installHub(null);
			clearInterval(pkiTimer);
			stopRetention();
			for (const ws of sockets) ws.close(1001, "control plane shutting down");
			await new Promise<void>((resolve) => {
				const force = setTimeout(() => {
					for (const ws of sockets) ws.terminate();
					server.closeAllConnections();
				}, 2_000);
				server.close(() => {
					clearTimeout(force);
					resolve();
				});
				server.closeIdleConnections();
			});
			wss.close();
			await Promise.allSettled([...offlineWrites]);
			await metrics.stop();
			stopRequestRetention();
			await requests.stop();
		},
	};
}
