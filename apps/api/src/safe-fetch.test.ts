import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AppError, classifyAddress, isLanAddress, isMetadataAddress } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertSafeUrlSyntax, resolveAllowed, safeFetch } from "./safe-fetch";

describe("classifyAddress", () => {
	const blocked = [
		"10.0.0.1",
		"10.255.255.255",
		"172.16.0.1",
		"172.31.255.255",
		"192.168.1.1",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"224.0.0.1",
		"255.255.255.255",
		"198.18.0.1",
		"fe80::1",
		"fc00::1",
		"fd12:3456::1",
		"ff02::1",
		"::",
		"::ffff:10.0.0.1",
		"::ffff:a9fe:a9fe",
		"64:ff9b::a00:1",
		"2002:a00:1::1",
		"2001:db8::1",
		"not-an-ip",
		"999.1.1.1",
	];
	it.each(blocked)("blocks %s", (ip) => {
		expect(classifyAddress(ip)).toBe("blocked");
	});

	it.each(["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"])(
		"calls %s loopback",
		(ip) => {
			expect(classifyAddress(ip)).toBe("loopback");
		},
	);

	it.each([
		"8.8.8.8",
		"140.82.112.3",
		"172.32.0.1",
		"11.0.0.1",
		"2606:4700::1111",
		"::ffff:8.8.8.8",
	])("accepts public %s", (ip) => {
		expect(classifyAddress(ip)).toBe("public");
	});
});

describe("assertSafeUrlSyntax", () => {
	const reject = (u: string, opts?: Parameters<typeof assertSafeUrlSyntax>[1]) =>
		expect(() => assertSafeUrlSyntax(new URL(u), opts)).toThrow(AppError);

	it("requires https unless http is explicitly allowed", () => {
		reject("http://example.com");
		expect(() =>
			assertSafeUrlSyntax(new URL("http://example.com"), { allowHttp: true }),
		).not.toThrow();
	});
	it("rejects credentials, private literals and local names", () => {
		reject("https://user:pw@example.com");
		reject("https://169.254.169.254/latest/meta-data");
		reject("https://10.1.2.3");
		reject("https://[::1]/");
		reject("https://[fd00::1]/");
		reject("https://localhost");
		reject("https://foo.localhost");
		reject("https://printer.local");
		reject("https://db.internal");
	});
	it("lets loopback through only when allowed", () => {
		reject("https://127.0.0.1");
		expect(() =>
			assertSafeUrlSyntax(new URL("http://localhost:5001"), {
				allowLoopback: true,
				allowHttp: true,
			}),
		).not.toThrow();
		reject("https://10.0.0.1", { allowLoopback: true });
	});
});

describe("resolveAllowed", () => {
	it("refuses a name when any answer is internal (DNS rebinding mix)", async () => {
		await expect(
			resolveAllowed("evil.example", {}, async () => ["8.8.8.8", "10.0.0.5"]),
		).rejects.toThrow(AppError);
	});
	it("refuses names that only resolve to loopback or metadata", async () => {
		await expect(resolveAllowed("a.example", {}, async () => ["127.0.0.1"])).rejects.toThrow(
			AppError,
		);
		await expect(
			resolveAllowed("b.example", { allowLoopback: true }, async () => ["169.254.169.254"]),
		).rejects.toThrow(AppError);
	});
	it("accepts public answers and loopback only when allowed", async () => {
		expect(await resolveAllowed("ok.example", {}, async () => ["8.8.8.8"])).toEqual(["8.8.8.8"]);
		expect(
			await resolveAllowed("l.example", { allowLoopback: true }, async () => ["127.0.0.1"]),
		).toEqual(["127.0.0.1"]);
	});
	it("reports unresolvable names without internals", async () => {
		await expect(
			resolveAllowed("nx.example", {}, async () => {
				throw new Error("ENOTFOUND secret-internal-detail");
			}),
		).rejects.toThrow("could not be resolved");
	});
});

describe("safeFetch against a real loopback server", () => {
	let server: Server;
	let port: number;
	const seen: { host: string | undefined; auth: string | undefined }[] = [];

	beforeAll(async () => {
		server = createServer((req: IncomingMessage, res: ServerResponse) => {
			seen.push({ host: req.headers.host, auth: req.headers.authorization });
			if (req.url === "/redirect") {
				res.writeHead(302, { location: "http://169.254.169.254/" }).end();
			} else if (req.url === "/big") {
				res.writeHead(200).end("x".repeat(2000));
			} else if (req.url === "/slow") {
				// never answers
			} else res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		port = (server.address() as AddressInfo).port;
	});
	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	});

	it("blocks loopback targets by default, by IP and by name", async () => {
		await expect(safeFetch({ url: new URL(`https://127.0.0.1:${port}/`) })).rejects.toThrow(
			AppError,
		);
		await expect(safeFetch({ url: new URL(`https://localhost:${port}/`) })).rejects.toThrow(
			AppError,
		);
		await expect(
			safeFetch({
				url: new URL(`https://rebind.example:${port}/`),
				resolver: async () => ["127.0.0.1"],
			}),
		).rejects.toThrow(AppError);
		expect(seen).toHaveLength(0);
	});

	it("never uses plain http for non-loopback hosts, even with loopback allowed", async () => {
		await expect(
			safeFetch({
				url: new URL(`http://public.example:${port}/`),
				allowLoopback: true,
				resolver: async () => ["8.8.8.8"],
			}),
		).rejects.toThrow(AppError);
	});

	it("connects to the validated address and keeps the requested Host", async () => {
		const res = await safeFetch({
			url: new URL(`http://registry.test:${port}/v2/`),
			allowLoopback: true,
			resolver: async () => ["127.0.0.1"],
			headers: { authorization: "Basic abc" },
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body)).toEqual({ ok: true });
		expect(seen.at(-1)).toEqual({ host: `registry.test:${port}`, auth: "Basic abc" });
	});

	it("does not follow redirects", async () => {
		const res = await safeFetch({
			url: new URL(`http://127.0.0.1:${port}/redirect`),
			allowLoopback: true,
		});
		expect(res.status).toBe(302);
		expect(res.headers.location).toBe("http://169.254.169.254/");
	});

	it("caps the response size", async () => {
		await expect(
			safeFetch({
				url: new URL(`http://127.0.0.1:${port}/big`),
				allowLoopback: true,
				maxBytes: 100,
			}),
		).rejects.toThrow("too large");
	});

	it("gives up after the timeout", async () => {
		await expect(
			safeFetch({
				url: new URL(`http://127.0.0.1:${port}/slow`),
				allowLoopback: true,
				timeoutMs: 300,
			}),
		).rejects.toThrow("could not be reached");
	});
});

describe("isLanAddress", () => {
	it.each([
		"10.0.0.1",
		"172.16.5.5",
		"172.31.255.255",
		"192.168.0.10",
		"100.64.0.1",
		"fd12:3456::1",
		"fc00::1",
		"::ffff:10.0.0.1",
		"::ffff:c0a8:101",
		"64:ff9b::a00:1",
	])("treats %s as a LAN address", (ip) => {
		expect(isLanAddress(ip)).toBe(true);
	});

	it.each([
		"8.8.8.8",
		"172.32.0.1",
		"100.128.0.1",
		"169.254.169.254",
		"fe80::1",
		"224.0.0.1",
		"0.0.0.0",
		"127.0.0.1",
		"::ffff:8.8.8.8",
		"ff02::1",
		"not-an-ip",
	])("does not treat %s as a LAN address", (ip) => {
		expect(isLanAddress(ip)).toBe(false);
	});
});

describe("allowPrivate", () => {
	const reject = (u: string, opts?: Parameters<typeof assertSafeUrlSyntax>[1]) =>
		expect(() => assertSafeUrlSyntax(new URL(u), opts)).toThrow(AppError);

	it("admits LAN and loopback literals and local names, never link-local or metadata", () => {
		for (const u of [
			"http://10.1.2.3",
			"http://192.168.1.5:8080",
			"https://100.64.1.1",
			"https://[fd00::5]",
			"http://127.0.0.1:9000",
			"https://ntfy.lan",
			"https://gotify.local",
			"http://nas.internal:8080",
		]) {
			expect(() =>
				assertSafeUrlSyntax(new URL(u), { allowPrivate: true, allowHttp: true }),
			).not.toThrow();
		}
		for (const u of [
			"https://169.254.169.254/latest/meta-data",
			"https://[fe80::1]",
			"https://224.0.0.1",
			"https://0.0.0.0",
			"https://198.18.0.1",
		]) {
			reject(u, { allowPrivate: true });
		}
	});

	it("keeps plain http off public literals", () => {
		reject("http://8.8.8.8", { allowPrivate: true, allowHttp: true });
	});

	it("is off unless asked for", () => {
		reject("https://10.1.2.3");
		reject("https://ntfy.lan.internal");
	});

	it("resolves names to LAN addresses only with the opt-in, and still refuses a mixed answer with metadata", async () => {
		await expect(resolveAllowed("nas.example", {}, async () => ["10.0.0.9"])).rejects.toThrow(
			AppError,
		);
		expect(
			await resolveAllowed("nas.example", { allowPrivate: true }, async () => ["10.0.0.9"]),
		).toEqual(["10.0.0.9"]);
		await expect(
			resolveAllowed("mix.example", { allowPrivate: true }, async () => [
				"10.0.0.9",
				"169.254.169.254",
			]),
		).rejects.toThrow(AppError);
		await expect(
			resolveAllowed("mix2.example", { allowPrivate: true }, async () => ["10.0.0.9", "8.8.8.8"]),
		).resolves.toEqual(["10.0.0.9", "8.8.8.8"]);
	});
});

describe("safeFetch POST", () => {
	let server: Server;
	let port: number;
	const seen: {
		method: string | undefined;
		body: string;
		type: string | undefined;
		length: string | undefined;
	}[] = [];

	beforeAll(async () => {
		server = createServer((req: IncomingMessage, res: ServerResponse) => {
			const chunks: Buffer[] = [];
			req.on("data", (c: Buffer) => chunks.push(c));
			req.on("end", () => {
				seen.push({
					method: req.method,
					body: Buffer.concat(chunks).toString("utf8"),
					type: req.headers["content-type"],
					length: req.headers["content-length"],
				});
				res.writeHead(202, { "retry-after": "7" }).end("accepted");
			});
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		port = (server.address() as AddressInfo).port;
	});
	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
	});

	it("sends the method, body and length, and returns status, headers and body", async () => {
		const body = JSON.stringify({ text: "héllo" });
		const res = await safeFetch({
			url: new URL(`http://127.0.0.1:${port}/hook`),
			method: "POST",
			body,
			headers: { "content-type": "application/json" },
			allowLoopback: true,
		});
		expect(res.status).toBe(202);
		expect(res.headers["retry-after"]).toBe("7");
		expect(res.body).toBe("accepted");
		expect(seen.at(-1)).toEqual({
			method: "POST",
			body,
			type: "application/json",
			length: String(Buffer.byteLength(body)),
		});
	});

	it("lets a LAN-opted target use plain http over a loopback address", async () => {
		const res = await safeFetch({
			url: new URL(`http://nas.test:${port}/`),
			method: "POST",
			body: "{}",
			allowPrivate: true,
			resolver: async () => ["127.0.0.1"],
		});
		expect(res.status).toBe(202);
	});

	it("refuses plain http to a public address even with the LAN opt-in", async () => {
		const before = seen.length;
		await expect(
			safeFetch({
				url: new URL(`http://public.test:${port}/`),
				method: "POST",
				body: "{}",
				allowPrivate: true,
				resolver: async () => ["8.8.8.8"],
			}),
		).rejects.toThrow("Only https");
		expect(seen).toHaveLength(before);
	});

	it("never reaches a private target without the opt-in", async () => {
		const before = seen.length;
		await expect(
			safeFetch({
				url: new URL(`https://lan.test:${port}/`),
				method: "POST",
				body: "{}",
				resolver: async () => ["10.0.0.9"],
			}),
		).rejects.toThrow(AppError);
		expect(seen).toHaveLength(before);
	});
});

describe("cloud metadata addresses", () => {
	it("are recognised in every form, including the ones the LAN opt-in would admit", () => {
		for (const ip of [
			"169.254.169.254",
			"100.100.100.200",
			"168.63.129.16",
			"192.0.0.192",
			"fd00:ec2::254",
			"fe80::1",
			"::ffff:169.254.169.254",
			"64:ff9b::a9fe:a9fe",
		]) {
			expect(isMetadataAddress(ip), ip).toBe(true);
		}
		for (const ip of ["8.8.8.8", "10.0.0.1", "192.168.1.1", "100.64.0.1", "::1", "fd12:3456::1"]) {
			expect(isMetadataAddress(ip), ip).toBe(false);
		}
	});

	it("stay refused with the LAN opt-in, even where the address is in a range it admits", async () => {
		await expect(
			resolveAllowed("meta.example", { allowPrivate: true }, async () => ["100.100.100.200"]),
		).rejects.toThrow(AppError);
		await expect(
			resolveAllowed("meta.example", { allowPrivate: true }, async () => ["168.63.129.16"]),
		).rejects.toThrow(AppError);
	});
});
