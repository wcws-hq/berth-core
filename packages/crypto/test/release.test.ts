import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ReleaseVerificationError, verifyReleaseManifest } from "../src";

const pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return { pem: publicKey.export({ type: "spki", format: "pem" }).toString(), key: privateKey };
};
const doc = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		schema: 1,
		product: "wcws-control",
		version: "1.2.0",
		channel: "stable",
		publishedAt: "2026-01-01T00:00:00.000Z",
		minimumFromVersion: "0.0.0",
		notes: "n",
		migrationNotes: "m",
		artifacts: [{ kind: "control", name: "c.tar.gz", size: 1, sha256: "a".repeat(64) }],
		...over,
	});
const signed = (text: string, key: ReturnType<typeof pair>["key"]) =>
	sign(null, Buffer.from(text), key).toString("base64");
const now = new Date("2026-06-01T00:00:00Z");
const reason = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		if (e instanceof ReleaseVerificationError) return e.reason;
		throw e;
	}
	return "ok";
};

describe("verifyReleaseManifest", () => {
	const a = pair();
	const text = doc();
	const input = { manifest: Buffer.from(text), signature: signed(text, a.key), keys: [a.pem], now };

	it("accepts a manifest signed by a pinned key, also one of several", () => {
		expect(verifyReleaseManifest(input).version).toBe("1.2.0");
		expect(verifyReleaseManifest({ ...input, keys: [pair().pem, a.pem] }).version).toBe("1.2.0");
	});
	it("refuses a tampered manifest", () => {
		const tampered = Buffer.from(text.replace("1.2.0", "9.9.9"));
		expect(reason(() => verifyReleaseManifest({ ...input, manifest: tampered }))).toBe(
			"bad_signature",
		);
	});
	it("refuses a signature from the wrong key and an empty key set", () => {
		expect(reason(() => verifyReleaseManifest({ ...input, keys: [pair().pem] }))).toBe(
			"bad_signature",
		);
		expect(reason(() => verifyReleaseManifest({ ...input, keys: ["# no key"] }))).toBe("no_keys");
	});
	it("refuses an unsupported schema, an expired manifest and the wrong channel", () => {
		const v2 = doc({ schema: 2 });
		expect(
			reason(() =>
				verifyReleaseManifest({
					...input,
					manifest: Buffer.from(v2),
					signature: signed(v2, a.key),
				}),
			),
		).toBe("unsupported_schema");
		const old = doc({ expiresAt: "2026-02-01T00:00:00.000Z" });
		expect(
			reason(() =>
				verifyReleaseManifest({
					...input,
					manifest: Buffer.from(old),
					signature: signed(old, a.key),
				}),
			),
		).toBe("expired");
		expect(reason(() => verifyReleaseManifest({ ...input, channel: "beta" }))).toBe(
			"wrong_channel",
		);
	});
	it("refuses an oversize manifest, a malformed signature and a bad artifact digest", () => {
		const big = doc({ notes: "x".repeat(300_000) });
		expect(
			reason(() =>
				verifyReleaseManifest({
					...input,
					manifest: Buffer.from(big),
					signature: signed(big, a.key),
				}),
			),
		).toBe("oversize");
		expect(reason(() => verifyReleaseManifest({ ...input, signature: "not base64!!" }))).toBe(
			"bad_signature",
		);
		const bad = doc({ artifacts: [{ kind: "control", name: "c", size: 1, sha256: "nothex" }] });
		expect(
			reason(() =>
				verifyReleaseManifest({
					...input,
					manifest: Buffer.from(bad),
					signature: signed(bad, a.key),
				}),
			),
		).toBe("malformed");
	});
});
