import { describe, expect, it } from "vitest";
import { expectedAddressOf, generatedHost, HOSTNAME_RE, hostLabelOf } from "../src";

describe("expectedAddressOf", () => {
	it("uses the connection address when it is public, unwrapping IPv4-mapped IPv6", () => {
		expect(expectedAddressOf({ connectedFrom: "93.184.216.34" })).toBe("93.184.216.34");
		expect(expectedAddressOf({ connectedFrom: "::ffff:93.184.216.34" })).toBe("93.184.216.34");
	});

	it("is null for loopback, private or missing addresses", () => {
		expect(expectedAddressOf({ connectedFrom: "::ffff:127.0.0.1" })).toBeNull();
		expect(expectedAddressOf({ connectedFrom: "10.1.2.3" })).toBeNull();
		expect(expectedAddressOf({ connectedFrom: "not an address" })).toBeNull();
		expect(expectedAddressOf({})).toBeNull();
	});
});

describe("hostLabelOf", () => {
	it("turns a name into one lowercase DNS label", () => {
		expect(hostLabelOf("My App_2")).toBe("my-app-2");
		expect(hostLabelOf("--Shop--")).toBe("shop");
		expect(hostLabelOf("!!!")).toBe("");
		expect(hostLabelOf("a".repeat(80)).length).toBeLessThanOrEqual(40);
	});
});

describe("generatedHost", () => {
	it("builds name.base-domain from an organization base domain", () => {
		expect(
			generatedHost({
				name: "Shop",
				baseDomain: "Apps.Example.com",
				serverAddress: "93.184.216.34",
			}),
		).toEqual({ host: "shop.apps.example.com", source: "base-domain" });
	});

	it("builds a sslip.io address from the server address when there is no base domain", () => {
		expect(
			generatedHost({ name: "shop", baseDomain: null, serverAddress: "93.184.216.34" }),
		).toEqual({ host: "shop.93-184-216-34.sslip.io", source: "server-address" });
		const v6 = generatedHost({ name: "shop", baseDomain: null, serverAddress: "2606:4700::1111" });
		expect(v6?.host).toBe("shop.2606-4700--1111.sslip.io");
		expect(HOSTNAME_RE.test(v6?.host ?? "")).toBe(true);
	});

	it("offers nothing when the server has no public address and no base domain is set", () => {
		expect(generatedHost({ name: "shop", baseDomain: null, serverAddress: null })).toBeNull();
		expect(generatedHost({ name: "shop", baseDomain: "", serverAddress: null })).toBeNull();
	});

	it("ignores an invalid base domain and an unusable name", () => {
		expect(
			generatedHost({ name: "shop", baseDomain: "not a domain", serverAddress: "93.184.216.34" })
				?.source,
		).toBe("server-address");
		expect(
			generatedHost({ name: "***", baseDomain: "apps.example.com", serverAddress: null }),
		).toBeNull();
	});
});
