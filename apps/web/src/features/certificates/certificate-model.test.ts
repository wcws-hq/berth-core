import { describe, expect, it } from "vitest";
import {
	daysLeftLabel,
	keyLabel,
	STATUS_META,
	suggestName,
	toCreateInput,
	usedByLabel,
	validateUpload,
} from "./certificate-model";
import { testKeyPem } from "./test-key-pem";

const CERT = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
const KEY = testKeyPem("PRIVATE KEY");

describe("status wording", () => {
	it("maps every status to a badge", () => {
		expect(STATUS_META.valid.tone).toBe("success");
		expect(STATUS_META.expiring.tone).toBe("warn");
		expect(STATUS_META.expired.tone).toBe("danger");
	});

	it("words the days left, singular and past", () => {
		expect(daysLeftLabel("valid", 90)).toBe("90 days left");
		expect(daysLeftLabel("expiring", 1)).toBe("1 day left");
		expect(daysLeftLabel("expiring", 0.4)).toBe("Expires today");
		expect(daysLeftLabel("expired", -3)).toBe("Expired 3 days ago");
		expect(daysLeftLabel("expired", -1)).toBe("Expired 1 day ago");
		expect(daysLeftLabel("expired", -0.2)).toBe("Expired today");
	});

	it("labels keys and usage", () => {
		expect(keyLabel("rsa", 2048)).toBe("RSA 2048");
		expect(keyLabel("ec", 256)).toBe("EC 256");
		expect(usedByLabel([])).toBe("Not used");
		expect(usedByLabel([{ name: "api" }])).toBe("1 service");
		expect(usedByLabel([{ name: "api" }, { name: "web" }])).toBe("2 services");
	});
});

describe("validateUpload", () => {
	const ok = { name: "wildcard", certificatePem: CERT, privateKeyPem: KEY };

	it("accepts plausible PEM markers, including RSA and EC key headers", () => {
		expect(validateUpload(ok)).toEqual({});
		expect(
			validateUpload({
				...ok,
				privateKeyPem: testKeyPem("EC PRIVATE KEY"),
			}),
		).toEqual({});
	});

	it("asks for every missing field", () => {
		expect(
			Object.keys(validateUpload({ name: " ", certificatePem: "", privateKeyPem: "" })).sort(),
		).toEqual(["certificatePem", "name", "privateKeyPem"]);
	});

	it("catches a swapped pair and an encrypted key", () => {
		const swapped = validateUpload({ ...ok, certificatePem: KEY, privateKeyPem: CERT });
		expect(swapped.certificatePem).toMatch(/private key/);
		expect(swapped.privateKeyPem).toMatch(/certificate/);
		const enc = validateUpload({
			...ok,
			privateKeyPem: testKeyPem("ENCRYPTED PRIVATE KEY"),
		});
		expect(enc.privateKeyPem).toMatch(/passphrase/);
	});

	it("rejects text without markers and oversized input", () => {
		expect(validateUpload({ ...ok, certificatePem: "hello" }).certificatePem).toMatch(
			/BEGIN CERTIFICATE/,
		);
		expect(validateUpload({ ...ok, privateKeyPem: "hello" }).privateKeyPem).toMatch(/PRIVATE KEY/);
		expect(
			validateUpload({ ...ok, certificatePem: `${CERT}${"A".repeat(70_000)}` }).certificatePem,
		).toMatch(/larger/);
	});

	it("trims what is sent", () => {
		expect(
			toCreateInput({ name: " a ", certificatePem: `\n${CERT}\n`, privateKeyPem: ` ${KEY} ` }),
		).toEqual({
			name: "a",
			certificatePem: CERT,
			privateKeyPem: KEY,
		});
	});
});

describe("suggestName", () => {
	it("drops the extension and common suffixes", () => {
		expect(suggestName("example.com-fullchain.pem")).toBe("example.com");
		expect(suggestName("site_cert.crt")).toBe("site");
		expect(suggestName("plain.pem")).toBe("plain");
	});
});
