import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import {
	type AddressInfo,
	createServer as createTcpServer,
	type Server as TcpServer,
} from "node:net";
import { createCertificateAuthority, createServerCertificate } from "@wcws/crypto";
import type { CheckConfig, HttpCheckConfig } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { safeFetch, safeTcpConnect, safeTlsPeer } from "../../safe-fetch";
import { type ProbeTransport, probeFromControlPlane, systemTransport } from "./probe";

/**
 * The control plane probe through the same seam production uses (`ProbeTransport`), pointed at servers on this
 * machine. The loopback guard is switched off only in `local`, which is what a test double is; `systemTransport` is
 * the real thing and must refuse every one of these servers.
 */
const local: ProbeTransport = {
	fetch: (req) => safeFetch({ ...req, allowLoopback: true }),
	tcp: (req) => safeTcpConnect({ ...req, allowLoopback: true }),
	tls: (req) => safeTlsPeer({ ...req, allowLoopback: true }),
};

const http = (url: string, over: Partial<HttpCheckConfig> = {}): HttpCheckConfig => ({
	type: "http",
	url,
	method: "GET",
	expectStatus: "200-399",
	keyword: null,
	keywordMode: "present",
	followRedirects: false,
	verifyTls: true,
	...over,
});

const listening = (server: Server): Promise<number> =>
	new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
	});

const close = (server: Server): Promise<void> =>
	new Promise((resolve) => {
		server.closeAllConnections();
		server.close(() => resolve());
	});

let plain: Server;
let plainPort: number;
let secure: Server;
let securePort: number;
let expired: Server;
let expiredPort: number;
let tcp: TcpServer;
let tcpPort: number;
const seen: string[] = [];

function plainHandler(req: IncomingMessage, res: ServerResponse): void {
	seen.push(`${req.method} ${req.url}`);
	const path = req.url ?? "/";
	if (path === "/ok") {
		res.writeHead(200).end("hello, ready");
	} else if (path === "/503") {
		res.writeHead(503).end("overloaded");
	} else if (path === "/302") {
		res.writeHead(302, { location: "/ok" }).end();
	} else if (path === "/big") {
		res.writeHead(200);
		res.write("a".repeat(2 * 1024 * 1024));
		res.end("NEEDLE");
	} else if (path === "/hang") {
		// never answers
	} else {
		res.writeHead(404).end("nope");
	}
}

beforeAll(async () => {
	plain = createHttpServer(plainHandler);
	plainPort = await listening(plain);

	const ca = await createCertificateAuthority({ commonName: "uptime test CA" });
	const good = await createServerCertificate({
		caCertPem: ca.certPem,
		caKeyPem: ca.privateKeyPem,
		hosts: ["127.0.0.1"],
		validityDays: 10,
	});
	secure = createHttpsServer({ key: good.privateKeyPem, cert: good.certPem }, (req, res) => {
		const path = req.url ?? "/";
		if (path === "/old") res.writeHead(301, { location: "/new" }).end();
		else if (path === "/new") res.writeHead(200).end("new page");
		else if (path === "/elsewhere") res.writeHead(301, { location: "https://evil.example/" }).end();
		else if (path === "/downgrade") res.writeHead(301, { location: "http://127.0.0.1/" }).end();
		else if (path === "/loop") res.writeHead(301, { location: "/loop" }).end();
		else res.writeHead(200).end("secure");
	});
	securePort = await listening(secure);

	const dead = await createServerCertificate({
		caCertPem: ca.certPem,
		caKeyPem: ca.privateKeyPem,
		hosts: ["127.0.0.1"],
		validityDays: 0,
	});
	expired = createHttpsServer({ key: dead.privateKeyPem, cert: dead.certPem }, (_req, res) => {
		res.writeHead(200).end("expired but answering");
	});
	expiredPort = await listening(expired);

	tcp = createTcpServer((socket) => socket.end());
	await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
	tcpPort = (tcp.address() as AddressInfo).port;
});

afterAll(async () => {
	await Promise.all([close(plain), close(secure), close(expired)]);
	await new Promise<void>((resolve) => tcp.close(() => resolve()));
});

const probe = (config: CheckConfig, timeoutSec = 5, transport: ProbeTransport = local) =>
	probeFromControlPlane(config, timeoutSec, transport);

describe("http checks", () => {
	it("passes when the status is in the expected set", async () => {
		const r = await probe(http(`http://127.0.0.1:${plainPort}/ok`));
		expect(r).toMatchObject({ ok: true, statusCode: 200 });
		expect(r.latencyMs).toBeGreaterThanOrEqual(0);
	});

	it("fails with only the status when it is not", async () => {
		const r = await probe(http(`http://127.0.0.1:${plainPort}/503`));
		expect(r).toMatchObject({ ok: false, statusCode: 503, error: "Unexpected status 503." });
		expect(JSON.stringify(r)).not.toContain("overloaded");
	});

	it("takes status sets and ranges", async () => {
		const url = `http://127.0.0.1:${plainPort}/503`;
		expect((await probe(http(url, { expectStatus: "200-299,503" }))).ok).toBe(true);
		expect((await probe(http(url, { expectStatus: "500-599" }))).ok).toBe(true);
		expect((await probe(http(url, { expectStatus: "200,201" }))).ok).toBe(false);
	});

	it("looks for a keyword that must be present", async () => {
		const url = `http://127.0.0.1:${plainPort}/ok`;
		expect((await probe(http(url, { keyword: "ready" }))).ok).toBe(true);
		const missing = await probe(http(url, { keyword: "absent-word" }));
		expect(missing).toMatchObject({
			ok: false,
			error: "The expected text was not found in the response.",
		});
	});

	it("looks for a keyword that must be absent", async () => {
		const url = `http://127.0.0.1:${plainPort}/ok`;
		expect((await probe(http(url, { keyword: "overloaded", keywordMode: "absent" }))).ok).toBe(
			true,
		);
		expect((await probe(http(url, { keyword: "ready", keywordMode: "absent" }))).ok).toBe(false);
	});

	it("does not follow redirects by default and judges the redirect itself", async () => {
		const before = seen.length;
		const url = `http://127.0.0.1:${plainPort}/302`;
		expect(await probe(http(url, { expectStatus: "200" }))).toMatchObject({
			ok: false,
			statusCode: 302,
		});
		expect(seen.slice(before)).toEqual(["GET /302"]);
		// a 3xx is inside the default expectation
		expect((await probe(http(url))).ok).toBe(true);
	});

	it("sends HEAD without reading a body", async () => {
		const before = seen.length;
		const r = await probe(http(`http://127.0.0.1:${plainPort}/ok`, { method: "HEAD" }));
		expect(r.ok).toBe(true);
		expect(seen.slice(before)).toEqual(["HEAD /ok"]);
	});

	it("caps what it reads: a large page is judged on its first 512 KiB, not failed", async () => {
		const url = `http://127.0.0.1:${plainPort}/big`;
		expect((await probe(http(url))).ok).toBe(true);
		// the keyword sits past the cap, so it is not seen
		expect((await probe(http(url, { keyword: "NEEDLE" }))).ok).toBe(false);
	});

	it("gives up at the timeout", async () => {
		const started = Date.now();
		const r = await probe(http(`http://127.0.0.1:${plainPort}/hang`), 1);
		expect(r).toMatchObject({ ok: false, error: "Timed out." });
		expect(Date.now() - started).toBeLessThan(4_000);
	});
});

describe("redirects that are followed", () => {
	const base = () => `https://127.0.0.1:${securePort}`;

	it("follows a same-host https redirect when the check allows it", async () => {
		const r = await probe(
			http(`${base()}/old`, { followRedirects: true, verifyTls: false, keyword: "new page" }),
		);
		expect(r).toMatchObject({ ok: true, statusCode: 200 });
	});

	it("refuses to follow a redirect to another host", async () => {
		const r = await probe(http(`${base()}/elsewhere`, { followRedirects: true, verifyTls: false }));
		expect(r.ok).toBe(false);
		expect(r.error).toContain("different host");
	});

	it("refuses to follow a downgrade to plain http", async () => {
		const r = await probe(http(`${base()}/downgrade`, { followRedirects: true, verifyTls: false }));
		expect(r.ok).toBe(false);
		expect(r.error).toContain("plain http");
	});

	it("stops a redirect loop", async () => {
		const r = await probe(http(`${base()}/loop`, { followRedirects: true, verifyTls: false }));
		expect(r).toMatchObject({ ok: false, error: "Too many redirects." });
	});
});

describe("tls", () => {
	it("refuses a certificate that does not verify unless the check turns verification off", async () => {
		const url = `https://127.0.0.1:${securePort}/`;
		const strict = await probe(http(url));
		expect(strict).toMatchObject({
			ok: false,
			error: "The TLS certificate could not be verified.",
		});
		const lax = await probe(http(url, { verifyTls: false }));
		expect(lax).toMatchObject({ ok: true, statusCode: 200 });
	});

	it("reads the days left from the certificate the server presented", async () => {
		const r = await probe(http(`https://127.0.0.1:${securePort}/`, { verifyTls: false }));
		expect(r.tlsDaysLeft).toBeGreaterThanOrEqual(9);
		expect(r.tlsDaysLeft).toBeLessThanOrEqual(10);
	});

	it("a tls-expiry check reports days left and fails when the chain is not trusted", async () => {
		const r = await probe({ type: "tls-expiry", host: "127.0.0.1", port: securePort });
		expect(r).toMatchObject({ ok: false, error: "The TLS certificate could not be verified." });
		expect(r.tlsDaysLeft).toBeGreaterThanOrEqual(9);
	});

	it("a tls-expiry check calls an expired certificate expired", async () => {
		const r = await probe({ type: "tls-expiry", host: "127.0.0.1", port: expiredPort });
		expect(r).toMatchObject({ ok: false, error: "The certificate has expired." });
		expect(r.tlsDaysLeft).toBeLessThan(0);
	});

	it("an http check against an expired certificate still reports the negative days", async () => {
		const r = await probe(http(`https://127.0.0.1:${expiredPort}/`, { verifyTls: false }));
		expect(r.ok).toBe(true);
		expect(r.tlsDaysLeft).toBeLessThan(0);
	});
});

describe("tcp checks", () => {
	it("connects to an open port", async () => {
		expect(await probe({ type: "tcp", host: "127.0.0.1", port: tcpPort })).toMatchObject({
			ok: true,
		});
	});

	it("reports a closed port as refused", async () => {
		const closed = createTcpServer();
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
		const port = (closed.address() as AddressInfo).port;
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		expect(await probe({ type: "tcp", host: "127.0.0.1", port })).toMatchObject({
			ok: false,
			error: "Connection refused.",
		});
	});
});

describe("the SSRF guard on the production transport", () => {
	const refused = "That address points at a private or internal network and is not allowed.";

	it("refuses loopback, private and metadata targets without connecting", async () => {
		const before = seen.length;
		for (const url of [
			`http://127.0.0.1:${plainPort}/ok`,
			"http://localhost/",
			"http://169.254.169.254/latest/meta-data/",
			"http://10.0.0.5/",
			"http://[::1]/",
			"http://192.168.1.1/",
			"http://nas.internal/",
			"http://printer.local/",
		]) {
			const r = await probe(http(url), 3, systemTransport);
			expect(r, url).toMatchObject({ ok: false, error: refused });
		}
		expect(seen).toHaveLength(before);
	});

	it("refuses a name that resolves to an internal address, so DNS cannot point it back inside", async () => {
		const before = seen.length;
		const rebinding: ProbeTransport = {
			...systemTransport,
			fetch: (req) => safeFetch({ ...req, resolver: async () => ["127.0.0.1"] }),
		};
		const r = await probe(http(`http://rebind.example:${plainPort}/ok`), 3, rebinding);
		expect(r).toMatchObject({ ok: false, error: refused });
		const mixed: ProbeTransport = {
			...systemTransport,
			fetch: (req) => safeFetch({ ...req, resolver: async () => ["93.184.216.34", "10.0.0.1"] }),
		};
		expect(await probe(http("http://mixed.example/"), 3, mixed)).toMatchObject({
			ok: false,
			error: refused,
		});
		expect(seen).toHaveLength(before);
	});

	it("refuses private targets for tcp and tls checks too", async () => {
		expect(
			await probe({ type: "tcp", host: "127.0.0.1", port: tcpPort }, 3, systemTransport),
		).toMatchObject({
			ok: false,
			error: refused,
		});
		expect(
			await probe({ type: "tls-expiry", host: "127.0.0.1", port: securePort }, 3, systemTransport),
		).toMatchObject({ ok: false, error: refused });
		expect(
			await probe({ type: "tcp", host: "localhost", port: tcpPort }, 3, systemTransport),
		).toMatchObject({
			ok: false,
			error: refused,
		});
	});

	it("never leaks the target's own words into the result", async () => {
		const r = await probe(http(`http://127.0.0.1:${plainPort}/503`));
		expect(JSON.stringify(r)).not.toMatch(/overloaded|127\.0\.0\.1/);
	});
});
