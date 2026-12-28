import { createHash, X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import {
	agentIdFromCertificate,
	buildCommand,
	certSha256Fingerprint,
	createCertificateAuthority,
	createServerCertificate,
	generateSigningKeyPair,
	signAgentCertificate,
	signCommand,
} from "@wcws/crypto";
import {
	AGENT_ROUTES,
	AGENT_SUBPROTOCOL,
	type AgentMessage,
	AgentMessageSchema,
	EnrollRequestSchema,
	type EnrollResponse,
	JOIN_TOKEN_PREFIX,
	MAX_FRAME_BYTES,
	newId,
	OpSchema,
	type SignedCommand,
} from "@wcws/shared";
import { type WebSocket, WebSocketServer } from "ws";
import { type OpInput, waitUntil } from "./fixtures";

export type Pki = {
	caPem: string;
	caKeyPem: string;
	caSha256: string;
};

export async function createPki(commonName = "Berth Test CA"): Promise<Pki> {
	const ca = await createCertificateAuthority({ commonName });
	return {
		caPem: ca.certPem,
		caKeyPem: ca.privateKeyPem,
		caSha256: certSha256Fingerprint(ca.certPem),
	};
}

type EnrollContext = {
	csrPem: string;
	agentId: string;
	pki: Pki;
	/** The response a well-behaved gateway would send. */
	honest: () => Promise<EnrollResponse>;
};

type EnrollReply = { status: number; body: string };

export type GatewayOptions = {
	pki?: Pki;
	/** Present leaf+CA (default) or only the leaf. */
	presentChain?: "full" | "leaf-only";
	/** A different pki signs the TLS leaf while the real CA is still appended to the chain. */
	leafSignedBy?: Pki;
	/** Replace the enroll response. */
	enrollReply?: (ctx: EnrollContext) => Promise<EnrollReply>;
	/** Rebind a previous gateway's port, to model a restarted control plane. */
	port?: number;
	signing?: { publicKeyPem: string; privateKeyPem: string };
	agentId?: string;
};

export type Received = { connection: number; message: AgentMessage };

/** An https + wss server shaped like the real gateway: enroll endpoint plus mTLS websocket. */
export class FakeGateway {
	readonly signing: { publicKeyPem: string; privateKeyPem: string };
	readonly received: Received[] = [];
	readonly secret = `s${"x".repeat(40)}`;
	enrollRequests = 0;
	/** SHA-256 of the client certificate presented on each accepted websocket, in order. */
	readonly clientCertFingerprints: string[] = [];
	connections = 0;
	/** Agent ids taken from the client certificate of each accepted socket. */
	readonly clientAgentIds: Array<string | null> = [];
	subprotocols: string[] = [];
	lastAgentId: string | null;
	private sockets: WebSocket[] = [];
	private readonly wss: WebSocketServer;

	private constructor(
		readonly pki: Pki,
		private readonly server: Server,
		readonly port: number,
		private readonly opts: GatewayOptions,
	) {
		this.signing = opts.signing ?? generateSigningKeyPair();
		this.lastAgentId = opts.agentId ?? null;
		this.wss = new WebSocketServer({
			noServer: true,
			maxPayload: MAX_FRAME_BYTES,
			handleProtocols: (protocols) =>
				protocols.has(AGENT_SUBPROTOCOL) ? AGENT_SUBPROTOCOL : false,
		});
		server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
		server.on("request", (req, res) => void this.onRequest(req, res));
	}

	static async start(opts: GatewayOptions = {}): Promise<FakeGateway> {
		const pki = opts.pki ?? (await createPki());
		const signer = opts.leafSignedBy ?? pki;
		const leaf = await createServerCertificate({
			caCertPem: signer.caPem,
			caKeyPem: signer.caKeyPem,
			hosts: ["127.0.0.1", "localhost"],
		});
		const chain =
			opts.presentChain === "leaf-only" ? leaf.certPem : [leaf.certPem, pki.caPem].join("\n");
		const server = createServer({
			key: leaf.privateKeyPem,
			cert: chain,
			// OpenSSL appends trusted CAs to the chain it sends, which would defeat the leaf-only scenario.
			ca: opts.presentChain === "leaf-only" ? undefined : pki.caPem,
			requestCert: true,
			rejectUnauthorized: false,
			minVersion: "TLSv1.2",
		});
		await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
		return new FakeGateway(pki, server, (server.address() as AddressInfo).port, opts);
	}

	get baseUrl(): string {
		return `https://127.0.0.1:${this.port}`;
	}

	get enrollUrl(): string {
		return `${this.baseUrl}${AGENT_ROUTES.enroll}`;
	}

	joinToken(overrides: { caSha256?: string; enrollUrl?: string; secret?: string } = {}): string {
		const payload = {
			gateway: this.baseUrl,
			enrollUrl: overrides.enrollUrl ?? this.enrollUrl,
			caSha256: overrides.caSha256 ?? this.pki.caSha256,
			secret: overrides.secret ?? this.secret,
		};
		return `${JOIN_TOKEN_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
	}

	get connected(): boolean {
		return this.sockets.some((s) => s.readyState === s.OPEN);
	}

	messagesOfType<T extends AgentMessage["type"]>(
		type: T,
	): Array<Extract<AgentMessage, { type: T }>> {
		return this.received
			.map((r) => r.message)
			.filter((m): m is Extract<AgentMessage, { type: T }> => m.type === type);
	}

	/** Sign and send an op the way the control plane does (op parsed first so defaults are signed). */
	sendCommand(
		op: OpInput,
		opts: { agentId?: string; now?: number; mutate?: (c: SignedCommand) => SignedCommand } = {},
	): SignedCommand {
		const agentId = opts.agentId ?? this.lastAgentId;
		if (!agentId) throw new Error("no agent has enrolled yet");
		const command = signCommand(
			buildCommand(agentId, OpSchema.parse(op), opts.now),
			this.signing.privateKeyPem,
		);
		this.sendFrame(
			JSON.stringify({ type: "command", command: opts.mutate ? opts.mutate(command) : command }),
		);
		return command;
	}

	sendFrame(data: string): void {
		const socket = this.sockets.at(-1);
		if (!socket) throw new Error("no agent connected");
		socket.send(data);
	}

	/** Cut the TCP connection without a close handshake. */
	dropConnections(): void {
		for (const s of this.sockets) s.terminate();
	}

	async waitFor<T extends AgentMessage["type"]>(
		type: T,
		predicate: (m: Extract<AgentMessage, { type: T }>) => boolean = () => true,
		timeoutMs = 5_000,
	): Promise<Extract<AgentMessage, { type: T }>> {
		let found: Extract<AgentMessage, { type: T }> | undefined;
		await waitUntil(
			() => {
				found = this.messagesOfType(type).find(predicate);
				return found !== undefined;
			},
			`a ${type} message`,
			timeoutMs,
		);
		if (!found) throw new Error("unreachable");
		return found;
	}

	async close(): Promise<void> {
		for (const s of this.sockets) s.terminate();
		this.wss.close();
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
		const tlsSocket = req.socket as TLSSocket;
		const peer = tlsSocket.getPeerCertificate(true);
		if (req.url !== AGENT_ROUTES.connect || !tlsSocket.authorized || !peer.raw) {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const agentId = agentIdFromCertificate(new X509Certificate(peer.raw).toString());
		this.wss.handleUpgrade(req, socket, head, (ws) => {
			const connection = ++this.connections;
			this.clientAgentIds.push(agentId);
			this.clientCertFingerprints.push(createHash("sha256").update(peer.raw).digest("hex"));
			this.subprotocols.push(ws.protocol);
			this.sockets.push(ws);
			ws.on("message", (data) => {
				const parsed = AgentMessageSchema.safeParse(JSON.parse(data.toString()));
				if (!parsed.success)
					throw new Error(`agent sent an invalid frame: ${JSON.stringify(parsed.error.issues)}`);
				this.received.push({ connection, message: parsed.data });
			});
			ws.on("error", () => undefined);
		});
	}

	private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "POST" || req.url !== AGENT_ROUTES.enroll) {
			res.writeHead(404).end();
			return;
		}
		this.enrollRequests++;
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const parsed = EnrollRequestSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString()));
		if (!parsed.success || parsed.data.secret !== this.secret) {
			res
				.writeHead(401, { "content-type": "application/json" })
				.end(JSON.stringify({ message: "invalid or used join token" }));
			return;
		}
		const agentId = newId("nod");
		const honest = async (): Promise<EnrollResponse> => ({
			agentId,
			certPem: await signAgentCertificate({
				caCertPem: this.pki.caPem,
				caKeyPem: this.pki.caKeyPem,
				csrPem: parsed.data.csrPem,
				agentId,
			}),
			caPem: this.pki.caPem,
			commandSigningPublicKeyPem: this.signing.publicKeyPem,
			gatewayUrl: this.baseUrl,
		});
		const reply = this.opts.enrollReply
			? await this.opts.enrollReply({ csrPem: parsed.data.csrPem, agentId, pki: this.pki, honest })
			: { status: 200, body: JSON.stringify(await honest()) };
		if (reply.status >= 200 && reply.status < 300) this.lastAgentId = agentId;
		res.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
	}
}
