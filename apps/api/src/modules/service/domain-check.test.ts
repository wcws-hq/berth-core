import { describe, expect, it } from "vitest";
import type { DnsLookup } from "../../dns-lookup";
import { checkDomainDns, resolvableName } from "./domain-check";

const noRecord = () => Object.assign(new Error("queryAaaa ENODATA"), { code: "ENODATA" }) as Error;

/** A resolver that answers from fixed tables; a missing name or type is "no record". */
const stub = (a: string[], aaaa: string[] = []): DnsLookup => ({
	resolve4: async () => {
		if (a.length === 0) throw noRecord();
		return a;
	},
	resolve6: async () => {
		if (aaaa.length === 0) throw noRecord();
		return aaaa;
	},
});

const EXPECTED = "93.184.216.34";
const OTHER = "8.8.4.4";

describe("checkDomainDns", () => {
	it("is ok when every A record is the server's address", async () => {
		const res = await checkDomainDns("shop.example.com", EXPECTED, stub([EXPECTED]));
		expect(res).toMatchObject({ status: "ok", records: [EXPECTED], expected: EXPECTED });
	});

	it("is wrong-address when the name points elsewhere, and names both addresses", async () => {
		const res = await checkDomainDns("shop.example.com", EXPECTED, stub([OTHER]));
		expect(res.status).toBe("wrong-address");
		expect(res.note).toContain(OTHER);
		expect(res.note).toContain(EXPECTED);
	});

	it("is wrong-address when only one of two A records matches", async () => {
		const res = await checkDomainDns("shop.example.com", EXPECTED, stub([EXPECTED, OTHER]));
		expect(res.status).toBe("wrong-address");
	});

	it("is unresolved when the name has no records", async () => {
		const res = await checkDomainDns("shop.example.com", EXPECTED, stub([]));
		expect(res).toMatchObject({ status: "unresolved", records: [] });
	});

	it("says the lookup failed, not that the name is missing, when the resolver errors", async () => {
		const broken: DnsLookup = {
			resolve4: async () => {
				throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
			},
			resolve6: async () => {
				throw Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
			},
		};
		const res = await checkDomainDns("shop.example.com", EXPECTED, broken);
		expect(res.status).toBe("unresolved");
		expect(res.note).toMatch(/failed or timed out/);
	});

	it("detects Cloudflare by address range and explains the SSL mode", async () => {
		const v4 = await checkDomainDns(
			"shop.example.com",
			EXPECTED,
			stub(["104.16.1.1", "172.67.3.4"]),
		);
		expect(v4.status).toBe("proxied");
		expect(v4.note).toMatch(/Cloudflare/);
		expect(v4.note).toMatch(/Full/);
		const v6 = await checkDomainDns("shop.example.com", EXPECTED, stub([], ["2606:4700::6810:1"]));
		expect(v6.status).toBe("proxied");
	});

	it("never calls a private address ok, and does not list it", async () => {
		for (const address of ["10.0.0.5", "192.168.1.20", "127.0.0.1", "169.254.169.254"]) {
			const res = await checkDomainDns("shop.example.com", address, stub([address]));
			expect(res.status).toBe("wrong-address");
			expect(res.records).not.toContain(address);
			expect(res.note).not.toContain(address);
		}
	});

	it("says the server address is unknown instead of guessing", async () => {
		const res = await checkDomainDns("shop.example.com", null, stub([EXPECTED]));
		expect(res.status).toBe("unknown-address");
		expect(res.expected).toBeNull();
		expect(res.note).toMatch(/public address is unknown/);
	});

	it("compares an IPv6 server address with AAAA records", async () => {
		const res = await checkDomainDns(
			"shop.example.com",
			"2001:4860::1",
			stub([], ["2001:4860::1"]),
		);
		expect(res.status).toBe("ok");
	});

	it("checks a sample name under a wildcard domain", async () => {
		const asked: string[] = [];
		const lookup: DnsLookup = {
			resolve4: async (h) => {
				asked.push(h);
				return [EXPECTED];
			},
			resolve6: async () => {
				throw noRecord();
			},
		};
		const res = await checkDomainDns("*.apps.example.com", EXPECTED, lookup);
		expect(res.status).toBe("ok");
		expect(asked[0]).toMatch(/\.apps\.example\.com$/);
		expect(asked[0]).not.toContain("*");
	});
});

describe("resolvableName", () => {
	it.each([
		"localhost",
		"app.localhost",
		"db.internal",
		"printer.local",
		"nas.lan",
		"router.home.arpa",
		"intranet",
		"10.0.0.1",
		"example..com",
		"not a host",
		"-bad.example.com",
	])("refuses %s without resolving it", (host) => {
		expect(() => resolvableName(host)).toThrow();
	});

	it("lowercases a valid public name", () => {
		expect(resolvableName("Shop.Example.com").name).toBe("shop.example.com");
	});
});
