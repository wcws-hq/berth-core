import { describe, expect, it } from "vitest";
import { assertSafeEndpoint } from "./destination";

describe("assertSafeEndpoint", () => {
	it("refuses every cloud metadata address, however it is written", () => {
		for (const endpoint of [
			"http://169.254.169.254",
			"http://100.100.100.200",
			"http://168.63.129.16",
			"http://192.0.0.192",
			"http://[fd00:ec2::254]",
			"http://[fe80::1]",
			"http://[::ffff:169.254.169.254]",
			"http://[::ffff:100.100.100.200]",
			"http://2852039166",
			"http://metadata.google.internal",
		]) {
			expect(() => assertSafeEndpoint(endpoint), endpoint).toThrow(/not allowed/);
		}
	});

	it("keeps allowing a private or loopback object store and a public one", () => {
		expect(assertSafeEndpoint("http://10.0.0.5:9000")).toBe("http://10.0.0.5:9000");
		expect(assertSafeEndpoint("http://127.0.0.1:9000")).toBe("http://127.0.0.1:9000");
		expect(assertSafeEndpoint("http://192.168.1.20:9000")).toBe("http://192.168.1.20:9000");
		expect(assertSafeEndpoint("https://s3.example.com")).toBe("https://s3.example.com");
	});
});
