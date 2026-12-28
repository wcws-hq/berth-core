import { createHash } from "node:crypto";
import { request } from "node:https";
import { createServer } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { CommandVerificationError, createCsr, ReplayGuard, verifyCommand } from "@wcws/crypto";
import {
	AGENT_ROUTES,
	AGENT_SUBPROTOCOL,
	type EnrollResponse,
	JOIN_TOKEN_PREFIX,
	JoinTokenPayloadSchema,
	type Op,
	type RuntimeKind,
	type SignedCommand,
} from "@wcws/shared";
import WebSocket from "ws";

export function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

/** Return from a handler to stay silent, like an agent dropping a command it could not verify. */
export const SILENT = Symbol("silent");

export type OpHandler = (op: Op, command: SignedCommand) => unknown | Promise<unknown>;

export async function waitUntil(
	predicate: () => boolean | Promise<boolean>,
	what: string,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

export function parseJoin(token: string) {
	return JoinTokenPayloadSchema.parse(
		JSON.parse(Buffer.from(token.slice(JOIN_TOKEN_PREFIX.length), "base64url").toString("utf8")),
	);
}

/** What the real agent does: take the CA from the handshake chain, trusted only by its pinned hash. */
function chainFromHandshake(url: URL): Promise<string[]> {
	return new Promise((resolve, reject) => {
		const socket = tlsConnect({
			host: url.hostname,
			port: Number(url.port),
			rejectUnauthorized: false,
		});
		socket.once("secureConnect", () => {
			const raws: Buffer[] = [];
			let cert = socket.getPeerCertificate(true);
			const seen = new Set<string>();
			while (cert?.raw && !seen.has(cert.fingerprint256)) {
				seen.add(cert.fingerprint256);
				raws.push(cert.raw);
				cert = cert.issuerCertificate;
			}
			socket.destroy();
			resolve(raws.map((r) => r.toString("base64")));
		});
		socket.once("error", reject);
	});
}

export async function pinnedCaPem(enrollUrl: string, caSha256: string): Promise<string> {
	const chain = await chainFromHandshake(new URL(enrollUrl));
	for (const b64 of chain) {
		const raw = Buffer.from(b64, "base64");
		if (createHash("sha256").update(raw).digest("hex") === caSha256) {
			const body = b64.match(/.{1,64}/g)?.join("\n") ?? "";
			return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
		}
	}
	throw new Error("no certificate in the handshake chain matches the pinned CA hash");
}

export function postJson(
	url: string,
	body: unknown,
	tls: { ca: string; cert?: string; key?: string },
): Promise<{ status: number; json: Record<string, unknown> }> {
	const payload = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = request(
			url,
			{
				method: "POST",
				ca: tls.ca,
				cert: tls.cert,
				key: tls.key,
				agent: false,
				headers: {
					"content-type": "application/json",
					"content-length": Buffer.byteLength(payload),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.once("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let json: Record<string, unknown> = {};
					try {
						json = JSON.parse(text) as Record<string, unknown>;
					} catch {
						json = { raw: text };
					}
					resolve({ status: res.statusCode ?? 0, json });
				});
			},
		);
		req.once("error", reject);
		req.end(payload);
	});
}

export type Identity = {
	agentId: string;
	certPem: string;
	keyPem: string;
	caPem: string;
	signingPublicKeyPem: string;
};

/** Enroll the way the real agent does: pin the CA, POST secret and CSR, keep the issued identity. */
export async function enrollAgent(
	joinToken: string,
	runtime: RuntimeKind = "docker",
): Promise<Identity> {
	const join = parseJoin(joinToken);
	const caPem = await pinnedCaPem(join.enrollUrl, join.caSha256);
	const { csrPem, privateKeyPem } = await createCsr("wcws-agent");
	const res = await postJson(
		join.enrollUrl,
		{ secret: join.secret, csrPem, hostname: "test-host", runtime },
		{ ca: caPem },
	);
	if (res.status !== 200)
		throw new Error(`enroll failed ${res.status}: ${JSON.stringify(res.json)}`);
	const body = res.json as unknown as EnrollResponse;
	return {
		agentId: body.agentId,
		certPem: body.certPem,
		keyPem: privateKeyPem,
		caPem,
		signingPublicKeyPem: body.commandSigningPublicKeyPem,
	};
}

const helloFrame = (agentId: string, over: Record<string, unknown> = {}) => ({
	type: "hello",
	protocol: 1,
	agentId,
	agentVersion: "0.0.0-test",
	runtime: "docker",
	capabilities: ["deploy", "exec", "ingress", "build"],
	info: {
		hostname: "test-host",
		os: "linux",
		arch: "arm64",
		cpus: 4,
		memoryMiB: 8192,
		runtimeVersion: "27.0.0",
	},
	...over,
});

export type Close = { code: number; reason: string };

/** One open agent socket with a built-in command verifier and responder. */
export class AgentSocket {
	/** Commands that passed `verifyCommand`, in arrival order. */
	readonly commands: SignedCommand[] = [];
	/** Why commands were refused by verification (the real agent drops them silently). */
	readonly rejected: string[] = [];
	/** Non-command control frames (stream.input, stream.resize). */
	readonly control: Array<Record<string, unknown>> = [];
	handler: OpHandler = () => ({});
	closed: Close | null = null;
	private readonly replay = new ReplayGuard();

	constructor(
		readonly ws: WebSocket,
		private readonly identity: Identity,
	) {
		ws.on("message", (data) => void this.onFrame(data.toString()));
		ws.once("close", (code, reason) => {
			this.closed = { code, reason: reason.toString() };
		});
		ws.on("error", () => undefined);
	}

	send(message: unknown): void {
		this.ws.send(typeof message === "string" ? message : JSON.stringify(message));
	}

	hello(over: Record<string, unknown> = {}): void {
		this.send(helloFrame(this.identity.agentId, over));
	}

	heartbeat(over: Record<string, unknown> = {}): void {
		this.send({
			type: "heartbeat",
			ts: Date.now(),
			node: { cpuPercent: 12.5, memoryUsedMiB: 2048, memoryTotalMiB: 8192, diskUsedGiB: 40 },
			workloads: [],
			statuses: [],
			...over,
		});
	}

	commandsOf(kind: Op["kind"]): SignedCommand[] {
		return this.commands.filter((c) => c.op.kind === kind);
	}

	async waitClosed(timeoutMs = 10_000): Promise<Close> {
		await waitUntil(() => this.closed !== null, "the socket to close", timeoutMs);
		if (!this.closed) throw new Error("unreachable");
		return this.closed;
	}

	private async onFrame(text: string): Promise<void> {
		const json = JSON.parse(text) as Record<string, unknown>;
		if (json.type !== "command") {
			this.control.push(json);
			return;
		}
		let command: SignedCommand;
		try {
			command = verifyCommand(json.command, this.identity.signingPublicKeyPem, {
				agentId: this.identity.agentId,
				replay: this.replay,
			});
		} catch (e) {
			this.rejected.push(e instanceof CommandVerificationError ? e.reason : "unknown");
			return;
		}
		this.commands.push(command);
		try {
			const data = await this.handler(command.op, command);
			if (data === SILENT) return;
			this.send({ type: "result", commandId: command.id, ok: true, data });
		} catch (e) {
			const err = e as { code?: string; message?: string };
			this.send({
				type: "result",
				commandId: command.id,
				ok: false,
				error: { code: err.code ?? "RUNTIME_ERROR", message: err.message ?? "failed" },
			});
		}
	}
}

export type ConnectResult =
	| { ok: true; socket: AgentSocket }
	| { ok: false; status: number | null; error: string };

/** Open the agent WebSocket with the given TLS identity; resolves with the refusal when the upgrade fails. */
export function connectAgent(
	gatewayUrl: string,
	identity: Identity,
	opts: { cert?: string | null; key?: string | null; autoHello?: boolean } = {},
): Promise<ConnectResult> {
	const url = new URL(gatewayUrl);
	url.protocol = "wss:";
	url.pathname = AGENT_ROUTES.connect;
	return new Promise((resolve) => {
		const ws = new WebSocket(url, AGENT_SUBPROTOCOL, {
			ca: identity.caPem,
			cert: opts.cert === null ? undefined : (opts.cert ?? identity.certPem),
			key: opts.key === null ? undefined : (opts.key ?? identity.keyPem),
			rejectUnauthorized: true,
			perMessageDeflate: false,
		});
		let settled = false;
		ws.once("open", () => {
			settled = true;
			const socket = new AgentSocket(ws, identity);
			if (opts.autoHello !== false) socket.hello();
			resolve({ ok: true, socket });
		});
		ws.once("unexpected-response", (_req, res) => {
			settled = true;
			resolve({ ok: false, status: res.statusCode ?? null, error: "unexpected response" });
			res.resume();
		});
		ws.once("error", (err) => {
			if (!settled) resolve({ ok: false, status: null, error: err.message });
		});
	});
}

export async function connectOk(
	gatewayUrl: string,
	identity: Identity,
	opts: { cert?: string | null; key?: string | null; autoHello?: boolean } = {},
): Promise<AgentSocket> {
	const res = await connectAgent(gatewayUrl, identity, opts);
	if (!res.ok) throw new Error(`connect refused: ${res.status ?? res.error}`);
	return res.socket;
}
