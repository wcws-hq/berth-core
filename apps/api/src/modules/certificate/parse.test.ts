import { describe, expect, it } from "vitest";
import {
	certificateCoversHost,
	certificateStatus,
	dueExpiryWindow,
	parseCertificateBundle,
} from "./parse";
import { issueTestCertificate, rsaKeyPem } from "./testing";

const NOW = new Date();

describe("parseCertificateBundle", () => {
	it("extracts subjects, issuer, validity and key details from a valid pair", async () => {
		const c = await issueTestCertificate(["app.example.com", "*.shop.example.com"], 90);
		const parsed = parseCertificateBundle(c.chainPem, c.privateKeyPem, NOW);
		expect(parsed.commonName).toBe("app.example.com");
		expect(parsed.subjects).toEqual(["app.example.com", "*.shop.example.com"]);
		expect(parsed.issuer).toBe("Test CA");
		expect(parsed.keyType).toBe("ec");
		expect(parsed.keyBits).toBe(256);
		expect(parsed.chainLength).toBe(2);
		expect(parsed.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(parsed.notAfter.getTime()).toBeGreaterThan(NOW.getTime() + 80 * 86_400_000);
		expect(parsed.chainPem.endsWith("-----END CERTIFICATE-----\n")).toBe(true);
	});

	it("rejects a key that belongs to another certificate", async () => {
		const a = await issueTestCertificate(["a.example.com"]);
		const b = await issueTestCertificate(["b.example.com"]);
		expect(() => parseCertificateBundle(a.chainPem, b.privateKeyPem, NOW)).toThrow(
			/does not match/,
		);
	});

	it("rejects weak RSA keys, unreadable keys and garbage chains", async () => {
		const c = await issueTestCertificate(["a.example.com"]);
		expect(() => parseCertificateBundle(c.chainPem, rsaKeyPem(1024), NOW)).toThrow(
			/at least 2048 bits/,
		);
		expect(() =>
			parseCertificateBundle(
				c.chainPem,
				"-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
				NOW,
			),
		).toThrow(/cannot be read/);
		expect(() => parseCertificateBundle("not a chain", c.privateKeyPem, NOW)).toThrow(
			/not a PEM certificate chain/,
		);
	});

	it("rejects a chain whose certificates are out of order", async () => {
		const c = await issueTestCertificate(["a.example.com"]);
		expect(() => parseCertificateBundle(`${c.caPem}${c.leafPem}`, c.privateKeyPem, NOW)).toThrow(
			/not issued by/,
		);
	});

	it("rejects an expired certificate", async () => {
		const c = await issueTestCertificate(["a.example.com"], 0);
		// A certificate with no validity ends the moment it is issued. Judge it a minute later, so the result does not
		// depend on how long issuing took (the file's NOW is captured when it loads, before the certificate exists).
		const later = new Date(Date.now() + 60_000);
		expect(() => parseCertificateBundle(c.chainPem, c.privateKeyPem, later)).toThrow(/expired/);
	});

	it("never puts key material in an error message", async () => {
		const a = await issueTestCertificate(["a.example.com"]);
		const b = await issueTestCertificate(["b.example.com"]);
		try {
			parseCertificateBundle(a.chainPem, b.privateKeyPem, NOW);
		} catch (e) {
			expect(String(e)).not.toContain("PRIVATE KEY");
			expect(String(e)).not.toContain(b.privateKeyPem.split("\n")[1] ?? "x");
		}
	});
});

describe("certificateCoversHost", () => {
	const cert = { commonName: "example.com", subjects: ["example.com", "*.shop.example.com"] };
	it("matches exact names and one wildcard label", () => {
		expect(certificateCoversHost(cert, "example.com")).toBe(true);
		expect(certificateCoversHost(cert, "a.shop.example.com")).toBe(true);
		expect(certificateCoversHost(cert, "a.b.shop.example.com")).toBe(false);
		expect(certificateCoversHost(cert, "shop.example.com")).toBe(false);
		expect(certificateCoversHost(cert, "other.com")).toBe(false);
	});
	it("falls back to the common name only without SANs", () => {
		expect(
			certificateCoversHost(
				{ commonName: "legacy.example.com", subjects: [] },
				"legacy.example.com",
			),
		).toBe(true);
		expect(
			certificateCoversHost(
				{ commonName: "legacy.example.com", subjects: ["other.com"] },
				"legacy.example.com",
			),
		).toBe(false);
	});
});

describe("expiry windows", () => {
	it("announces each window once, smallest first when several are crossed", () => {
		expect(dueExpiryWindow(60, null)).toBeNull();
		expect(dueExpiryWindow(29, null)).toBe(30);
		expect(dueExpiryWindow(29, 30)).toBeNull();
		expect(dueExpiryWindow(9, null)).toBe(14);
		expect(dueExpiryWindow(6, 14)).toBe(7);
		expect(dueExpiryWindow(-1, 1)).toBe(0);
		expect(dueExpiryWindow(-5, 0)).toBeNull();
	});
	it("classifies status", () => {
		const day = 86_400_000;
		expect(certificateStatus(new Date(NOW.getTime() + 90 * day), NOW).status).toBe("valid");
		expect(certificateStatus(new Date(NOW.getTime() + 10 * day), NOW).status).toBe("expiring");
		expect(certificateStatus(new Date(NOW.getTime() - day), NOW).status).toBe("expired");
	});
});
