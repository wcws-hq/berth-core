import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { type OutboundFetch, safeFetch, setOutboundFetch } from "../../safe-fetch";

type CapturedRequest = {
	method: string;
	path: string;
	headers: Record<string, string>;
	body: string;
	/** Host of the URL the code asked for, before it was pointed at the local server. */
	originalHost: string;
	/** Whether the caller opted in to private targets. */
	allowPrivate: boolean;
};

export type FakeProvider = {
	port: number;
	requests: CapturedRequest[];
	/** What the next requests answer with. */
	reply: { status: number; body: string; headers: Record<string, string> };
	close(): Promise<void>;
};

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/** A local HTTP server standing in for Slack, Discord, Gotify and friends. */
export async function startFakeProvider(): Promise<FakeProvider> {
	const requests: CapturedRequest[] = [];
	const provider: FakeProvider = {
		port: 0,
		requests,
		reply: { status: 200, body: "ok", headers: {} },
		close: () => closeServer(server),
	};
	const server: Server = createServer((req, res) => {
		void readBody(req).then((body) => {
			const headers = Object.fromEntries(
				Object.entries(req.headers).map(([k, v]) => [
					k,
					Array.isArray(v) ? v.join(",") : (v ?? ""),
				]),
			);
			requests.push({
				method: req.method ?? "",
				path: req.url ?? "",
				headers,
				body,
				originalHost: headers["x-original-host"] ?? "",
				allowPrivate: headers["x-allow-private"] === "1",
			});
			res.writeHead(provider.reply.status, provider.reply.headers);
			res.end(provider.reply.body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	provider.port = (server.address() as AddressInfo).port;
	return provider;
}

const closeServer = (server: Server | TcpServer): Promise<void> =>
	new Promise((resolve) => {
		server.close(() => resolve());
		if ("closeAllConnections" in server) server.closeAllConnections();
	});

/**
 * Route every outbound request to the fake provider through the real `safeFetch` (POST, headers and body
 * included), keeping the original host and the private-target flag on record. Returns the uninstall function.
 */
export function installFakeProvider(provider: FakeProvider): () => void {
	const fetcher: OutboundFetch = (req) =>
		safeFetch({
			...req,
			url: new URL(`${req.url.pathname}${req.url.search}`, `http://127.0.0.1:${provider.port}`),
			allowLoopback: true,
			allowPrivate: false,
			headers: {
				...req.headers,
				"x-original-host": req.url.host,
				"x-allow-private": req.allowPrivate ? "1" : "0",
			},
		});
	setOutboundFetch(fetcher);
	return () => setOutboundFetch(null);
}

export type FakeSmtp = {
	port: number;
	/** One entry per accepted message. */
	messages: { from: string; to: string[]; data: string; sawStartTls: boolean; sawAuth: boolean }[];
	close(): Promise<void>;
};

/** A minimal SMTP server (no TLS, no auth) that accepts messages, enough to drive nodemailer end to end. */
export async function startFakeSmtp(): Promise<FakeSmtp> {
	const messages: FakeSmtp["messages"] = [];
	const server = createTcpServer((socket) => {
		let buffer = "";
		let from = "";
		let to: string[] = [];
		let data: string | null = null;
		let sawStartTls = false;
		let sawAuth = false;
		const send = (line: string) => socket.write(`${line}\r\n`);
		send("220 fake.smtp ESMTP");
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (;;) {
				if (data !== null) {
					const end = buffer.indexOf("\r\n.\r\n");
					if (end === -1) return;
					data += buffer.slice(0, end);
					buffer = buffer.slice(end + 5);
					messages.push({ from, to, data, sawStartTls, sawAuth });
					data = null;
					send("250 queued");
					continue;
				}
				const eol = buffer.indexOf("\r\n");
				if (eol === -1) return;
				const line = buffer.slice(0, eol);
				buffer = buffer.slice(eol + 2);
				const upper = line.toUpperCase();
				if (upper.startsWith("EHLO") || upper.startsWith("HELO")) send("250 fake.smtp");
				else if (upper.startsWith("STARTTLS")) {
					sawStartTls = true;
					send("454 TLS not available");
				} else if (upper.startsWith("AUTH")) {
					sawAuth = true;
					send("235 ok");
				} else if (upper.startsWith("MAIL FROM")) {
					from = line.slice(10).replace(/[<>]/g, "").trim();
					to = [];
					send("250 ok");
				} else if (upper.startsWith("RCPT TO")) {
					to.push(line.slice(8).replace(/[<>]/g, "").trim());
					send("250 ok");
				} else if (upper === "DATA") {
					data = "";
					send("354 go ahead");
				} else if (upper === "QUIT") {
					send("221 bye");
					socket.end();
				} else send("250 ok");
			}
		});
		socket.on("error", () => undefined);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		messages,
		close: () => closeServer(server),
	};
}
