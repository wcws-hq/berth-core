import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	AGENT_CAPABILITIES,
	type AgentResult,
	type ProbeResult,
	ProbeResultSchema,
} from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProbeHttpRequest, ProbeHttpResponse, ProbeNetwork } from "../src/probe";
import { runProbe, systemProbeNetwork } from "../src/probe";
import { waitUntil } from "./helpers/fixtures";
import { Harness } from "./helpers/harness";

/** A network that answers from tables and records what the agent asked for. */
class FakeNetwork implements ProbeNetwork {
	dns = new Map<string, string[]>();
	requests: ProbeHttpRequest[] = [];
	tcpCalls: Array<{ address: string; port: number }> = [];
	respond: (req: ProbeHttpRequest) => ProbeHttpResponse | Promise<ProbeHttpResponse> = () => ({
		status: 200,
		location: null,
		body: "ok",
		tlsExpiresAt: null,
	});
	tlsAnswer = { expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(), authorized: true };

	async resolve(host: string): Promise<string[]> {
		const found = this.dns.get(host);
		if (!found) throw Object.assign(new Error("no such host"), { code: "ENOTFOUND" });
		return found;
	}
	async request(req: ProbeHttpRequest): Promise<ProbeHttpResponse> {
		this.requests.push(req);
		return this.respond(req);
	}
	async tcp(address: string, port: number): Promise<void> {
		this.tcpCalls.push({ address, port });
	}
	async tls(): Promise<{ expiresAt: string; authorized: boolean }> {
		return this.tlsAnswer;
	}
}

const REFUSAL = "The target address is not allowed from this node.";

let net: FakeNetwork;
let h: Harness;

beforeEach(async () => {
	net = new FakeNetwork();
	h = await Harness.create({ probeNetwork: net });
});
afterEach(async () => {
	await h.dispose();
});

const http = (url: string, over: Record<string, unknown> = {}) => ({
	type: "http" as const,
	url,
	...over,
});

async function probe(
	target: Record<string, unknown>,
	opts: { allowPrivate?: boolean; timeoutSec?: number } = {},
): Promise<ProbeResult> {
	const result = await h.run({
		kind: "probe.run",
		target,
		timeoutSec: opts.timeoutSec ?? 5,
		allowPrivate: opts.allowPrivate ?? false,
	} as never);
	if (!result.ok) throw new Error(`probe.run failed: ${result.error.code} ${result.error.message}`);
	return ProbeResultSchema.parse(result.data);
}

describe("probe.run through the dispatcher", () => {
	it("is refused on a node without the probe capability", async () => {
		await h.dispose();
		h = await Harness.create({
			probeNetwork: net,
			capabilities: AGENT_CAPABILITIES.filter((c) => c !== "probe"),
		});
		const result = await h.run({
			kind: "probe.run",
			target: http("https://example.com/"),
			timeoutSec: 5,
			allowPrivate: false,
		} as never);
		expect(result).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
		expect(net.requests).toHaveLength(0);
	});

	it("runs an http probe against the validated address and answers with the short result", async () => {
		net.dns.set("example.com", ["93.184.216.34"]);
		const r = await probe(http("https://example.com/health"));
		expect(r).toMatchObject({ ok: true, statusCode: 200 });
		expect(net.requests).toHaveLength(1);
		expect(net.requests[0]).toMatchObject({
			address: "93.184.216.34",
			method: "GET",
			verifyTls: true,
		});
		expect(net.requests[0]?.url.hostname).toBe("example.com");
		// the answer carries no body and nothing else of the target
		expect(Object.keys(r).sort()).toEqual(["latencyMs", "ok", "statusCode"]);
	});

	it("judges status sets and keywords the way the control plane does", async () => {
		net.dns.set("example.com", ["93.184.216.34"]);
		net.respond = () => ({ status: 503, location: null, body: "overloaded", tlsExpiresAt: null });
		expect(await probe(http("https://example.com/"))).toMatchObject({
			ok: false,
			statusCode: 503,
			error: "Unexpected status 503.",
		});
		expect((await probe(http("https://example.com/", { expectStatus: "500-599" }))).ok).toBe(true);
		net.respond = () => ({ status: 200, location: null, body: "hello ready", tlsExpiresAt: null });
		expect((await probe(http("https://example.com/", { keyword: "ready" }))).ok).toBe(true);
		const missing = await probe(http("https://example.com/", { keyword: "nope" }));
		expect(missing).toMatchObject({
			ok: false,
			error: "The expected text was not found in the response.",
		});
		expect(
			(await probe(http("https://example.com/", { keyword: "ready", keywordMode: "absent" }))).ok,
		).toBe(false);
	});

	it("reports the days left on the certificate", async () => {
		net.dns.set("example.com", ["93.184.216.34"]);
		net.respond = () => ({
			status: 200,
			location: null,
			body: "",
			tlsExpiresAt: new Date(h.clock.now() + 12.5 * 86_400_000).toISOString(),
		});
		expect(await probe(http("https://example.com/"))).toMatchObject({ ok: true, tlsDaysLeft: 12 });
		net.tlsAnswer = {
			expiresAt: new Date(h.clock.now() + 19.5 * 86_400_000).toISOString(),
			authorized: true,
		};
		const tls = await probe({ type: "tls-expiry", host: "example.com", port: 443 });
		expect(tls).toMatchObject({ ok: true, tlsDaysLeft: 19 });
		net.tlsAnswer = {
			expiresAt: new Date(h.clock.now() - 86_400_000).toISOString(),
			authorized: false,
		};
		expect(await probe({ type: "tls-expiry", host: "example.com", port: 443 })).toMatchObject({
			ok: false,
			error: "The certificate has expired.",
		});
	});

	it("checks tcp ports", async () => {
		net.dns.set("db.example.com", ["93.184.216.35"]);
		expect(await probe({ type: "tcp", host: "db.example.com", port: 5432 })).toMatchObject({
			ok: true,
		});
		expect(net.tcpCalls).toEqual([{ address: "93.184.216.35", port: 5432 }]);
	});

	it("follows a same-host https redirect only when the check allows it", async () => {
		net.dns.set("example.com", ["93.184.216.34"]);
		net.respond = (req) =>
			req.url.pathname === "/old"
				? { status: 301, location: "/new", body: "", tlsExpiresAt: null }
				: { status: 200, location: null, body: "new", tlsExpiresAt: null };
		expect(await probe(http("https://example.com/old", { expectStatus: "200" }))).toMatchObject({
			ok: false,
			statusCode: 301,
		});
		expect(
			await probe(http("https://example.com/old", { expectStatus: "200", followRedirects: true })),
		).toMatchObject({
			ok: true,
			statusCode: 200,
		});
		net.respond = () => ({
			status: 301,
			location: "https://evil.example/",
			body: "",
			tlsExpiresAt: null,
		});
		const away = await probe(http("https://example.com/", { followRedirects: true }));
		expect(away).toMatchObject({ ok: false });
		expect(away.error).toContain("different host");
		net.respond = () => ({ status: 301, location: "/", body: "", tlsExpiresAt: null });
		expect(await probe(http("https://example.com/", { followRedirects: true }))).toMatchObject({
			ok: false,
			error: "Too many redirects.",
		});
	});
});

describe("what a node will not connect to", () => {
	it("refuses private, loopback and reserved addresses unless the control plane allowed private probes", async () => {
		for (const [host, ip] of [
			["lan.example", "10.0.0.5"],
			["home.example", "192.168.1.20"],
			["cgnat.example", "100.64.1.1"],
			["loop.example", "127.0.0.1"],
			["ula.example", "fd12:3456::1"],
			["v6loop.example", "::1"],
		] as const) {
			net.dns.set(host, [ip]);
			const r = await probe(http(`http://${host}/`));
			expect(r, host).toMatchObject({ ok: false, error: REFUSAL });
		}
		expect(net.requests).toHaveLength(0);
	});

	it("reaches them when allowed: a node probes its own network", async () => {
		for (const [host, ip] of [
			["lan.example", "10.0.0.5"],
			["home.example", "192.168.1.20"],
			["loop.example", "127.0.0.1"],
			["ula.example", "fd12:3456::1"],
		] as const) {
			net.dns.set(host, [ip]);
			const r = await probe(http(`http://${host}:3000/`), { allowPrivate: true });
			expect(r, host).toMatchObject({ ok: true });
		}
		expect(await probe(http("http://192.168.1.20/"), { allowPrivate: true })).toMatchObject({
			ok: true,
		});
		expect(
			await probe({ type: "tcp", host: "10.0.0.7", port: 22 }, { allowPrivate: true }),
		).toMatchObject({ ok: true });
	});

	it("never reaches cloud metadata addresses, allowed or not, by literal or by name", async () => {
		const metadata = [
			"169.254.169.254",
			"100.100.100.200",
			"168.63.129.16",
			"fd00:ec2::254",
			"::ffff:169.254.169.254",
		];
		for (const allowPrivate of [false, true]) {
			for (const ip of metadata) {
				const lit = ip.includes(":") ? `[${ip}]` : ip;
				expect(
					await probe(http(`http://${lit}/latest/meta-data/`), { allowPrivate }),
					`${ip} ${allowPrivate}`,
				).toMatchObject({
					ok: false,
					error: REFUSAL,
				});
				net.dns.set(`meta-${allowPrivate}.example`, [ip]);
				expect(
					await probe(http(`http://meta-${allowPrivate}.example/`), { allowPrivate }),
				).toMatchObject({
					ok: false,
					error: REFUSAL,
				});
				expect(
					await probe(
						{ type: "tcp", host: ip.includes(":") ? "meta-tcp.example" : ip, port: 80 },
						{ allowPrivate },
					),
				).toMatchObject({
					ok: false,
				});
			}
		}
		expect(net.requests).toHaveLength(0);
		expect(net.tcpCalls).toHaveLength(0);
	});

	it("refuses multicast, unspecified and link-local addresses even when private probes are allowed", async () => {
		for (const ip of [
			"224.0.0.1",
			"0.0.0.0",
			"255.255.255.255",
			"fe80::1",
			"ff02::1",
			"169.254.1.1",
		]) {
			const lit = ip.includes(":") ? `[${ip}]` : ip;
			expect(await probe(http(`http://${lit}/`), { allowPrivate: true }), ip).toMatchObject({
				ok: false,
				error: REFUSAL,
			});
		}
	});

	it("does not trust a name that resolves to a public and a private address at once", async () => {
		net.dns.set("mixed.example", ["93.184.216.34", "10.0.0.5"]);
		expect(await probe(http("https://mixed.example/"))).toMatchObject({
			ok: false,
			error: REFUSAL,
		});
		net.dns.set("mixed-meta.example", ["93.184.216.34", "169.254.169.254"]);
		expect(await probe(http("https://mixed-meta.example/"), { allowPrivate: true })).toMatchObject({
			ok: false,
			error: REFUSAL,
		});
		expect(net.requests).toHaveLength(0);
	});

	it("checks every hop of a redirect, so a redirect cannot lead inside", async () => {
		net.dns.set("example.com", ["93.184.216.34"]);
		let hop = 0;
		net.respond = () => {
			hop++;
			return { status: 301, location: "/next", body: "", tlsExpiresAt: null };
		};
		// the name starts public and turns private on the second lookup (DNS rebinding)
		const flipping = new FakeNetwork();
		let lookups = 0;
		flipping.resolve = async () => (++lookups === 1 ? ["93.184.216.34"] : ["10.0.0.5"]);
		flipping.respond = () => ({ status: 301, location: "/next", body: "", tlsExpiresAt: null });
		const result = await runProbe(
			{
				kind: "probe.run",
				target: {
					type: "http",
					url: "https://rebind.example/",
					method: "GET",
					expectStatus: "200",
					keyword: null,
					keywordMode: "present",
					followRedirects: true,
					verifyTls: true,
				},
				timeoutSec: 5,
				allowPrivate: false,
			},
			{ network: flipping, clock: { now: () => Date.now() }, signal: new AbortController().signal },
		);
		expect(result).toMatchObject({ ok: false, error: REFUSAL });
		expect(flipping.requests).toHaveLength(1);
		expect(hop).toBe(0);
	});

	it("reports an unresolvable name as a failed check, not a crash", async () => {
		const r = await probe(http("https://nowhere.example/"));
		expect(r).toMatchObject({ ok: false, error: "The host name did not resolve." });
	});

	it("tells the control plane when it is already running as many probes as it takes", async () => {
		net.dns.set("example.com", ["93.184.216.34"]);
		const release: Array<() => void> = [];
		net.respond = () =>
			new Promise<ProbeHttpResponse>((resolve) =>
				release.push(() => resolve({ status: 200, location: null, body: "", tlsExpiresAt: null })),
			);
		const ids = Array.from(
			{ length: 16 },
			() =>
				h.send({
					kind: "probe.run",
					target: http("https://example.com/"),
					timeoutSec: 5,
					allowPrivate: false,
				} as never).id,
		);
		await waitUntil(() => release.length === 16, "sixteen probes in flight");
		const seventeenth = await h.run({
			kind: "probe.run",
			target: http("https://example.com/"),
			timeoutSec: 5,
			allowPrivate: false,
		} as never);
		expect(seventeenth).toMatchObject({ ok: false, error: { code: "RATE_LIMITED" } });
		for (const r of release) r();
		const results: AgentResult[] = await Promise.all(ids.map((id) => h.result(id)));
		expect(results.every((r) => r.ok)).toBe(true);
	});
});

describe("the real network, against a server on this machine", () => {
	let server: Server;
	let port: number;
	const seen: string[] = [];

	beforeEach(async () => {
		server = createServer((req: IncomingMessage, res: ServerResponse) => {
			seen.push(`${req.method} ${req.url}`);
			if (req.url === "/big") {
				res.writeHead(200);
				res.write("a".repeat(2 * 1024 * 1024));
				res.end("NEEDLE");
			} else {
				res.writeHead(200).end("hello");
			}
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		port = (server.address() as AddressInfo).port;
		seen.length = 0;
	});
	afterEach(async () => {
		await new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		});
	});

	const run = (url: string, allowPrivate: boolean, over: Record<string, unknown> = {}) =>
		runProbe(
			{
				kind: "probe.run",
				target: {
					type: "http",
					url,
					method: "GET",
					expectStatus: "200-399",
					keyword: null,
					keywordMode: "present",
					followRedirects: false,
					verifyTls: true,
					...over,
				},
				timeoutSec: 5,
				allowPrivate,
			},
			{
				network: systemProbeNetwork,
				clock: { now: () => Date.now() },
				signal: new AbortController().signal,
			},
		);

	it("reaches a loopback server only when private probes are allowed", async () => {
		expect(await run(`http://127.0.0.1:${port}/`, false)).toMatchObject({
			ok: false,
			error: REFUSAL,
		});
		expect(seen).toHaveLength(0);
		expect(await run(`http://127.0.0.1:${port}/`, true)).toMatchObject({
			ok: true,
			statusCode: 200,
		});
		expect(seen).toEqual(["GET /"]);
	});

	it("stops reading a large answer: it is judged on the first 512 KiB, not failed", async () => {
		expect((await run(`http://127.0.0.1:${port}/big`, true)).ok).toBe(true);
		// the keyword sits beyond the cap
		expect((await run(`http://127.0.0.1:${port}/big`, true, { keyword: "NEEDLE" })).ok).toBe(false);
	});

	it("keeps loopback names working: localhost resolves and is judged by address", async () => {
		expect(await run(`http://localhost:${port}/`, false)).toMatchObject({
			ok: false,
			error: REFUSAL,
		});
	});
});
