import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { createCsr, createServerCertificate, signAgentCertificate } from "@wcws/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { downloadStream } from "../src/download";
import { createPki } from "./helpers/gateway";

const CONTENT = Buffer.from("a database dump, byte for byte ".repeat(4096));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("downloadStream", () => {
	let server: Server;
	let url: string;
	let tls: { ca: string; cert: string; key: string };
	/** What the gateway answers to the next request. */
	let answer: (req: IncomingMessage, res: ServerResponse) => void;

	beforeAll(async () => {
		const pki = await createPki();
		const leaf = await createServerCertificate({
			caCertPem: pki.caPem,
			caKeyPem: pki.caKeyPem,
			hosts: ["127.0.0.1"],
		});
		const csr = await createCsr("x");
		tls = {
			ca: pki.caPem,
			key: csr.privateKeyPem,
			cert: await signAgentCertificate({
				caCertPem: pki.caPem,
				caKeyPem: pki.caKeyPem,
				csrPem: csr.csrPem,
				agentId: "nod_download",
			}),
		};
		server = createServer({ key: leaf.privateKeyPem, cert: leaf.certPem }, (req, res) =>
			answer(req, res),
		);
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		url = `https://127.0.0.1:${(server.address() as AddressInfo).port}/agent/dump/grant`;
	});
	afterAll(async () => {
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		server.closeAllConnections();
		await closed.promise;
	});

	const serve = (body: Buffer, announced = body.length) => {
		answer = (_req, res) => {
			res.writeHead(200, { "content-length": announced });
			res.end(body);
		};
	};
	const read = async (expected: Buffer) => {
		const stream = await downloadStream(url, tls, {
			sizeBytes: expected.length,
			sha256: sha256(expected),
			signal: new AbortController().signal,
			what: "dump",
		});
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks);
	};

	it("delivers exactly the announced bytes", async () => {
		serve(CONTENT);
		expect((await read(CONTENT)).equals(CONTENT)).toBe(true);
	});

	it("fails at the end when the bytes are the right length but not the right content", async () => {
		const tampered = Buffer.concat([CONTENT.subarray(0, CONTENT.length - 1), Buffer.from("!")]);
		serve(tampered);
		await expect(read(CONTENT)).rejects.toThrow("does not match its recorded digest");
	});

	it("fails when fewer bytes arrive than the grant said", async () => {
		serve(CONTENT.subarray(0, CONTENT.length - 10));
		await expect(read(CONTENT)).rejects.toThrow("does not match its recorded digest");
	});

	it("does not start a download that announces more than the grant, or that the gateway refuses", async () => {
		serve(Buffer.concat([CONTENT, Buffer.from("more")]));
		await expect(read(CONTENT)).rejects.toThrow("unexpected size");
		answer = (_req, res) => {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ message: "Not found." }));
		};
		await expect(read(CONTENT)).rejects.toThrow("refused the dump download (HTTP 404)");
	});
});
