import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	agentIdFromCertificate,
	buildCommand,
	CommandVerificationError,
	CryptoError,
	certificateIsSignedBy,
	certSha256Fingerprint,
	chainHash,
	createCertificateAuthority,
	createCsr,
	createServerCertificate,
	GENESIS_HASH,
	generateSigningKeyPair,
	isEnvelope,
	loadKeyring,
	ReplayGuard,
	rotateKeyring,
	safeEqual,
	signAgentCertificate,
	signCommand,
	verifyCommand,
} from "../src";

describe("envelope encryption", () => {
	const dir = () => mkdtempSync(join(tmpdir(), "wcws-keys-"));

	it("round-trips and binds ciphertext to its context", () => {
		const ring = loadKeyring({ dir: dir() });
		const env = ring.encrypt("s3cret-value", "secret:sec_1");
		expect(isEnvelope(env)).toBe(true);
		expect(env).not.toContain("s3cret");
		expect(ring.decrypt(env, "secret:sec_1")).toBe("s3cret-value");
		expect(() => ring.decrypt(env, "secret:sec_2")).toThrow(CryptoError);
	});

	it("fails closed on tampering", () => {
		const ring = loadKeyring({ dir: dir() });
		const env = ring.encrypt("x", "c");
		const parts = env.split(".");
		parts[4] = `${parts[4]?.slice(0, -2)}AA`;
		expect(() => ring.decrypt(parts.join("."), "c")).toThrow(CryptoError);
		expect(() => ring.decrypt("plain text", "c")).toThrow(CryptoError);
	});

	it("stores the key file with 0600 and rotates while keeping old data readable", () => {
		const d = dir();
		const ring = loadKeyring({ dir: d });
		expect(statSync(join(d, "master.keys.json")).mode & 0o777).toBe(0o600);
		const old = ring.encrypt("v", "ctx");
		const rotated = rotateKeyring(d);
		expect(rotated.currentVersion).toBe(2);
		expect(rotated.needsRewrap(old)).toBe(true);
		const fresh = rotated.rewrap(old, "ctx");
		expect(rotated.needsRewrap(fresh)).toBe(false);
		expect(rotated.decrypt(fresh, "ctx")).toBe("v");
		expect(rotated.decrypt(old, "ctx")).toBe("v");
	});
});

describe("command signing", () => {
	const op = { kind: "node.inspect" } as const;

	it("verifies a signed command once and rejects replay", () => {
		const keys = generateSigningKeyPair();
		const replay = new ReplayGuard();
		const cmd = signCommand(buildCommand("nod_a", op), keys.privateKeyPem);
		expect(verifyCommand(cmd, keys.publicKeyPem, { agentId: "nod_a", replay }).op.kind).toBe(
			"node.inspect",
		);
		expect(() => verifyCommand(cmd, keys.publicKeyPem, { agentId: "nod_a", replay })).toThrow(
			expect.objectContaining({ reason: "replay" }),
		);
	});

	it("rejects tampering, wrong agent, wrong key and expiry", () => {
		const keys = generateSigningKeyPair();
		const other = generateSigningKeyPair();
		const cmd = signCommand(buildCommand("nod_a", op, 1_000_000), keys.privateKeyPem);
		const v = (c: unknown, pub = keys.publicKeyPem, agentId = "nod_a", now = 1_000_500) =>
			verifyCommand(c, pub, { agentId, replay: new ReplayGuard(), now });
		const reason = (fn: () => unknown) => {
			try {
				fn();
			} catch (e) {
				return e instanceof CommandVerificationError ? e.reason : "other";
			}
			return "none";
		};
		expect(reason(() => v({ ...cmd, op: { kind: "workload.stop", ref: {} } }))).toBe("malformed");
		expect(reason(() => v({ ...cmd, expiresAt: cmd.expiresAt + 1 }))).toBe("bad_signature");
		expect(reason(() => v(cmd, other.publicKeyPem))).toBe("bad_signature");
		expect(reason(() => v(cmd, keys.publicKeyPem, "nod_b"))).toBe("wrong_agent");
		expect(reason(() => v(cmd, keys.publicKeyPem, "nod_a", cmd.expiresAt + 1))).toBe("expired");
		expect(reason(() => v(cmd))).toBe("none");
	});
});

describe("internal CA", () => {
	it("issues agent client certs with a SPIFFE identity chained to the CA", async () => {
		const ca = await createCertificateAuthority({ commonName: "Berth Test CA" });
		const { csrPem } = await createCsr("laptop");
		const cert = await signAgentCertificate({
			caCertPem: ca.certPem,
			caKeyPem: ca.privateKeyPem,
			csrPem,
			agentId: "nod_abc",
		});
		expect(agentIdFromCertificate(cert)).toBe("nod_abc");
		expect(await certificateIsSignedBy(cert, ca.certPem)).toBe(true);
		const rogue = await createCertificateAuthority({ commonName: "Rogue" });
		expect(await certificateIsSignedBy(cert, rogue.certPem)).toBe(false);
		expect(certSha256Fingerprint(ca.certPem)).toMatch(/^[a-f0-9]{64}$/);
	});

	it("rejects a CSR with a broken signature", async () => {
		const ca = await createCertificateAuthority({ commonName: "CA" });
		const { csrPem } = await createCsr("x");
		const lines = csrPem.split("\n");
		const mid = Math.floor(lines.length / 2);
		lines[mid] = (lines[mid] ?? "").replace(/[A-Za-z]/, (c) => (c === "A" ? "B" : "A"));
		await expect(
			signAgentCertificate({
				caCertPem: ca.certPem,
				caKeyPem: ca.privateKeyPem,
				csrPem: lines.join("\n"),
				agentId: "n",
			}),
		).rejects.toThrow();
	});

	it("issues a server certificate with SANs", async () => {
		const ca = await createCertificateAuthority({ commonName: "CA" });
		const srv = await createServerCertificate({
			caCertPem: ca.certPem,
			caKeyPem: ca.privateKeyPem,
			hosts: ["localhost", "127.0.0.1"],
		});
		expect(await certificateIsSignedBy(srv.certPem, ca.certPem)).toBe(true);
	});
});

describe("tokens and chains", () => {
	it("compares strings in constant time semantics", () => {
		expect(safeEqual("abc", "abc")).toBe(true);
		expect(safeEqual("abc", "abd")).toBe(false);
		expect(safeEqual("abc", "abcd")).toBe(false);
	});
	it("chains hashes so that editing history changes every later link", () => {
		const a = chainHash(GENESIS_HASH, { action: "x", n: 1 });
		const b = chainHash(a, { action: "y", n: 2 });
		const forged = chainHash(chainHash(GENESIS_HASH, { action: "x", n: 9 }), { action: "y", n: 2 });
		expect(b).not.toBe(forged);
	});
});
