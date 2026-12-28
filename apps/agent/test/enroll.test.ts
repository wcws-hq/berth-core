import { X509Certificate } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	agentIdFromCertificate,
	certSha256Fingerprint,
	createCsr,
	signAgentCertificate,
} from "@wcws/crypto";
import { JOIN_TOKEN_PREFIX } from "@wcws/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_FILES, agentDir, IdentityError, loadIdentity } from "../src/config";
import { EnrollmentError, enroll, parseJoinToken } from "../src/enroll";
import { createPki, FakeGateway } from "./helpers/gateway";

let dataDir: string;
const gateways: FakeGateway[] = [];

async function gateway(opts: Parameters<typeof FakeGateway.start>[0] = {}): Promise<FakeGateway> {
	const gw = await FakeGateway.start(opts);
	gateways.push(gw);
	return gw;
}

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-enroll-"));
});

afterEach(async () => {
	await Promise.all(gateways.splice(0).map((g) => g.close()));
	await rm(dataDir, { recursive: true, force: true });
});

async function expectRefused(promise: Promise<unknown>, message: RegExp): Promise<void> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(EnrollmentError);
	expect((error as Error).message).toMatch(message);
}

async function noIdentityWritten(): Promise<void> {
	await expect(readdir(agentDir(dataDir))).rejects.toMatchObject({ code: "ENOENT" });
}

describe("parseJoinToken", () => {
	const payload = {
		gateway: "https://gw.example.com:4443",
		enrollUrl: "https://gw.example.com:4443/agent/enroll",
		caSha256: "a".repeat(64),
		secret: "s".repeat(40),
	};
	const encode = (value: unknown) =>
		`${JOIN_TOKEN_PREFIX}${Buffer.from(JSON.stringify(value)).toString("base64url")}`;

	it("decodes a valid token", () => {
		expect(parseJoinToken(encode(payload))).toEqual(payload);
	});

	it("tolerates surrounding whitespace from copy and paste", () => {
		expect(parseJoinToken(`  ${encode(payload)}\n`).caSha256).toBe(payload.caSha256);
	});

	it.each([
		["a wrong prefix", `wcws_join_v2.${Buffer.from("{}").toString("base64url")}`],
		["characters outside base64url", `${JOIN_TOKEN_PREFIX}not base64!`],
		["an empty body", JOIN_TOKEN_PREFIX],
		["non-JSON content", `${JOIN_TOKEN_PREFIX}${Buffer.from("hello").toString("base64url")}`],
		["a payload that fails the schema", encode({ ...payload, caSha256: "ZZ" })],
		["a short secret", encode({ ...payload, secret: "short" })],
		[
			"a plain http enroll URL",
			encode({ ...payload, enrollUrl: "http://gw.example.com/agent/enroll" }),
		],
		["a plain http gateway URL", encode({ ...payload, gateway: "http://gw.example.com" })],
	])("rejects %s", (_name, token) => {
		expect(() => parseJoinToken(token)).toThrow(EnrollmentError);
	});

	it("never echoes the token secret in error messages", () => {
		try {
			parseJoinToken(encode({ ...payload, caSha256: "bad" }));
		} catch (e) {
			expect((e as Error).message).not.toContain(payload.secret);
		}
	});
});

describe("enroll", () => {
	it("pins the CA, obtains a certificate and persists the identity with strict permissions", async () => {
		const gw = await gateway();
		const result = await enroll({
			token: gw.joinToken(),
			dataDir,
			runtime: "docker",
			enableBuild: true,
			hostname: "node-1",
		});

		expect(result.agentId).toBe(gw.lastAgentId);
		const dir = agentDir(dataDir);
		expect((await stat(dir)).mode & 0o777).toBe(0o700);
		expect((await stat(join(dir, AGENT_FILES.key))).mode & 0o777).toBe(0o600);
		expect(await readdir(dir).then((f) => f.sort())).toEqual(
			["agent.json", "ca.crt", "client.crt", "client.key", "signing.pub"].sort(),
		);

		const caPem = await readFile(join(dir, AGENT_FILES.ca), "utf8");
		expect(certSha256Fingerprint(caPem)).toBe(gw.pki.caSha256);
		const certPem = await readFile(join(dir, AGENT_FILES.cert), "utf8");
		expect(agentIdFromCertificate(certPem)).toBe(result.agentId);
		expect(await readFile(join(dir, AGENT_FILES.signingPublicKey), "utf8")).toBe(
			gw.signing.publicKeyPem,
		);

		const identity = await loadIdentity(dataDir);
		expect(identity.config).toMatchObject({
			agentId: result.agentId,
			runtime: "docker",
			enableBuild: true,
			gatewayUrl: gw.baseUrl,
			caSha256: gw.pki.caSha256,
		});
		expect(JSON.stringify(identity.config)).not.toContain(gw.secret);
	});

	it("records the kubernetes selection", async () => {
		const gw = await gateway();
		await enroll({
			token: gw.joinToken(),
			dataDir,
			runtime: "kubernetes",
			kubeconfigPath: "/tmp/kubeconfig",
			kubeContext: "kind-wcws",
			enableBuild: false,
		});
		const { config } = await loadIdentity(dataDir);
		expect(config).toMatchObject({
			runtime: "kubernetes",
			kubeconfigPath: "/tmp/kubeconfig",
			kubeContext: "kind-wcws",
		});
	});

	it("refuses when the CA fingerprint in the token matches nothing the server presents, and never sends the secret", async () => {
		const gw = await gateway();
		await expectRefused(
			enroll({
				token: gw.joinToken({ caSha256: "0".repeat(64) }),
				dataDir,
				runtime: "docker",
				enableBuild: false,
			}),
			/no certificate presented by the server matches/,
		);
		expect(gw.enrollRequests).toBe(0);
		await noIdentityWritten();
	});

	it("refuses when the server presents only its leaf certificate", async () => {
		const gw = await gateway({ presentChain: "leaf-only" });
		await expectRefused(
			enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
			/no certificate presented by the server matches/,
		);
		expect(gw.enrollRequests).toBe(0);
		await noIdentityWritten();
	});

	it("refuses an impostor whose leaf is signed by another CA even if the genuine CA certificate is in its chain", async () => {
		const attacker = await createPki("Attacker CA");
		const genuine = await createPki("Genuine CA");
		const gw = await gateway({ pki: genuine, leafSignedBy: attacker });
		await expectRefused(
			enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
			/no certificate presented by the server matches|not signed by the pinned CA/,
		);
		expect(gw.enrollRequests).toBe(0);
		await noIdentityWritten();
	});

	it("refuses an unreachable enroll URL", async () => {
		const gw = await gateway();
		const token = gw.joinToken({ enrollUrl: "https://127.0.0.1:1/agent/enroll" });
		await expectRefused(
			enroll({ token, dataDir, runtime: "docker", enableBuild: false, timeoutMs: 2000 }),
			/Could not reach/,
		);
		await noIdentityWritten();
	});

	it("does not spend the token when the runtime preflight fails", async () => {
		const gw = await gateway();
		await expectRefused(
			enroll({
				token: gw.joinToken(),
				dataDir,
				runtime: "docker",
				enableBuild: false,
				preflight: async () => {
					throw new Error("Cannot connect to the Docker daemon");
				},
			}),
			/docker runtime is not usable on this node: Cannot connect to the Docker daemon/,
		);
		expect(gw.enrollRequests).toBe(0);
		await noIdentityWritten();
	});

	it("surfaces a gateway rejection with its status and message", async () => {
		const gw = await gateway();
		await expectRefused(
			enroll({
				token: gw.joinToken({ secret: "w".repeat(40) }),
				dataDir,
				runtime: "docker",
				enableBuild: false,
			}),
			/rejected enrollment \(HTTP 401\): invalid or used join token/,
		);
		await noIdentityWritten();
	});

	describe("rejects a response that fails verification", () => {
		it("with a different CA than the pin", async () => {
			const other = await createPki("Other CA");
			const gw = await gateway({
				enrollReply: async ({ honest }) => ({
					status: 200,
					body: JSON.stringify({ ...(await honest()), caPem: other.caPem }),
				}),
			});
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				/CA does not match the pinned CA/,
			);
			await noIdentityWritten();
		});

		it("with a client certificate signed by another CA", async () => {
			const other = await createPki("Other CA");
			const gw = await gateway({
				enrollReply: async ({ csrPem, agentId, honest }) => ({
					status: 200,
					body: JSON.stringify({
						...(await honest()),
						certPem: await signAgentCertificate({
							caCertPem: other.caPem,
							caKeyPem: other.caKeyPem,
							csrPem,
							agentId,
						}),
					}),
				}),
			});
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				/not signed by the pinned CA/,
			);
			await noIdentityWritten();
		});

		it("whose certificate carries a different agent id than the response", async () => {
			const gw = await gateway({
				enrollReply: async ({ honest }) => ({
					status: 200,
					body: JSON.stringify({ ...(await honest()), agentId: "nod_someoneelse" }),
				}),
			});
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				/does not carry the agent id/,
			);
			await noIdentityWritten();
		});

		it("whose certificate was issued for a key the agent does not hold", async () => {
			const gw = await gateway({
				enrollReply: async ({ agentId, pki, honest }) => {
					const foreign = await createCsr("foreign");
					return {
						status: 200,
						body: JSON.stringify({
							...(await honest()),
							certPem: await signAgentCertificate({
								caCertPem: pki.caPem,
								caKeyPem: pki.caKeyPem,
								csrPem: foreign.csrPem,
								agentId,
							}),
						}),
					};
				},
			});
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				/issued for a different key/,
			);
			await noIdentityWritten();
		});

		it("with a command signing key that is not Ed25519", async () => {
			const gw = await gateway({
				enrollReply: async ({ pki, honest }) => ({
					status: 200,
					body: JSON.stringify({
						...(await honest()),
						commandSigningPublicKeyPem: new X509Certificate(pki.caPem).publicKey
							.export({ type: "spki", format: "pem" })
							.toString(),
					}),
				}),
			});
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				/not an Ed25519 public key/,
			);
			await noIdentityWritten();
		});

		it("with a plain http gateway URL", async () => {
			const gw = await gateway({
				enrollReply: async ({ honest }) => ({
					status: 200,
					body: JSON.stringify({ ...(await honest()), gatewayUrl: "http://127.0.0.1:1" }),
				}),
			});
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				/gateway URL must use TLS/,
			);
			await noIdentityWritten();
		});

		it.each([
			["is not JSON", "<html>oops</html>", /not valid JSON/],
			["has the wrong shape", JSON.stringify({ agentId: "x" }), /expected shape/],
		])("that %s", async (_name, body, message) => {
			const gw = await gateway({ enrollReply: async () => ({ status: 200, body }) });
			await expectRefused(
				enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
				message,
			);
			await noIdentityWritten();
		});
	});

	it("refuses to enroll twice into the same data directory and does not contact the server", async () => {
		const gw = await gateway();
		await enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false });
		const before = gw.enrollRequests;
		await expectRefused(
			enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false }),
			/already enrolled/,
		);
		expect(gw.enrollRequests).toBe(before);
	});
});

describe("loadIdentity", () => {
	async function enrolled(): Promise<FakeGateway> {
		const gw = await gateway();
		await enroll({ token: gw.joinToken(), dataDir, runtime: "docker", enableBuild: false });
		return gw;
	}

	it("fails with guidance when nothing is enrolled", async () => {
		await expect(loadIdentity(dataDir)).rejects.toThrow(/wcws-agent enroll/);
	});

	it("refuses a private key readable by group or others", async () => {
		await enrolled();
		const { chmod } = await import("node:fs/promises");
		await chmod(join(agentDir(dataDir), AGENT_FILES.key), 0o640);
		await expect(loadIdentity(dataDir)).rejects.toThrow(/0600/);
	});

	it("refuses a CA file that no longer matches the pin", async () => {
		await enrolled();
		const other = await createPki("Swapped CA");
		await writeFile(join(agentDir(dataDir), AGENT_FILES.ca), other.caPem);
		await expect(loadIdentity(dataDir)).rejects.toThrow(IdentityError);
	});

	it("refuses an expired certificate unless asked for status only", async () => {
		await enrolled();
		const farFuture = Date.now() + 400 * 24 * 60 * 60 * 1000;
		await expect(loadIdentity(dataDir, { now: farFuture })).rejects.toThrow(/expired/);
		await expect(
			loadIdentity(dataDir, { now: farFuture, allowExpired: true }),
		).resolves.toBeDefined();
	});
});
