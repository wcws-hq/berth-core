import { X509Certificate } from "node:crypto";
import {
	agentIdFromCertificate,
	certificateIsSignedBy,
	createCertificateAuthority,
	createCsr,
	sha256Hex,
	signAgentCertificate,
} from "@wcws/crypto";
import { auditLog, enrollToken, instanceSecret, instanceSetting, node } from "@wcws/db";
import { AppError, type Op, type WorkloadRef } from "@wcws/shared";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type AgentSocket,
	connectAgent,
	connectOk,
	enrollAgent,
	freePort,
	type Identity,
	parseJoin,
	pinnedCaPem,
	postJson,
	SILENT,
	waitUntil,
} from "../../../test/agent-client";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { type GatewayOptions, type RunningGateway, startGateway } from "./index";
import { ensurePki } from "./pki";

type Env = {
	h: Harness;
	owner: Actor;
	gw: RunningGateway;
	url: string;
	mint(name: string, runtime?: "docker" | "kubernetes"): Promise<string>;
	enroll(name: string): Promise<Identity>;
	nodeRow(id: string): Promise<typeof node.$inferSelect | undefined>;
};

async function setup(options: GatewayOptions = {}): Promise<Env> {
	const port = await freePort();
	const url = `https://127.0.0.1:${port}`;
	const h = await createHarness({ WCWS_GATEWAY_URL: url });
	const orgId = await h.createOrg("Gateway");
	const owner = await h.addUser(orgId, "owner");
	const gw = await startGateway(h.deps, { enrollPerMinute: 1000, ...options });
	const mint = async (name: string, runtime: "docker" | "kubernetes" = "docker") =>
		(await owner.caller.node.createEnrollToken({ name, runtime })).token;
	return {
		h,
		owner,
		gw,
		url,
		mint,
		enroll: async (name) => enrollAgent(await mint(name)),
		nodeRow: async (id) => (await h.deps.db.select().from(node).where(eq(node.id, id)).limit(1))[0],
	};
}

async function teardown(env: Env): Promise<void> {
	await env.gw.close();
	await env.h.close();
}

const ref = (name = "web"): WorkloadRef => ({
	workloadId: `svc_${name}`,
	orgSlug: "acme-corp",
	projectSlug: "storefront",
	environmentSlug: "production",
	name,
});

describe("instance PKI", () => {
	let h: Harness;
	beforeAll(async () => {
		h = await createHarness();
	});
	afterAll(async () => {
		await h.close();
	});

	it("creates the CA, signing key and gateway certificate once, with private keys encrypted at rest", async () => {
		const hosts = ["127.0.0.1", "localhost"];
		const first = await ensurePki(h.deps.db, h.deps.keyring, hosts);
		const second = await ensurePki(h.deps.db, h.deps.keyring, hosts);
		expect(second.caSha256).toBe(first.caSha256);
		expect(second.signingPublicKeyPem).toBe(first.signingPublicKeyPem);
		expect(second.server.certPem).toBe(first.server.certPem);

		const secrets = await h.deps.db.select().from(instanceSecret);
		expect(secrets.map((s) => s.name).sort()).toEqual([
			"pki.ca_key",
			"pki.gateway_key",
			"pki.signing_key",
		]);
		for (const s of secrets) {
			expect(s.value.startsWith("wenv1.")).toBe(true);
			expect(s.value).not.toContain("PRIVATE KEY");
			expect(h.deps.keyring.decrypt(s.value, `instance_secret.value:${s.name}`)).toContain(
				"PRIVATE KEY",
			);
			expect(() => h.deps.keyring.decrypt(s.value, `instance_secret:${s.name}`)).toThrow();
		}
		const settings = await h.deps.db
			.select()
			.from(instanceSetting)
			.where(isNull(instanceSetting.organizationId));
		expect(JSON.stringify(settings)).not.toContain("PRIVATE KEY");
		// The CLI reads the CA from this key without the keyring (apps/cli enroll-token).
		expect(settings.find((s) => s.key === "pki.ca_cert")?.value).toContain("BEGIN CERTIFICATE");
		const server = new X509Certificate(first.server.certPem);
		expect(server.subjectAltName).toContain("IP Address:127.0.0.1");
		expect(server.subjectAltName).toContain("DNS:localhost");
	});

	it("re-issues the gateway certificate when the host list changes or it nears expiry, keeping the CA", async () => {
		const before = await ensurePki(h.deps.db, h.deps.keyring, ["127.0.0.1", "localhost"]);
		const withHost = await ensurePki(h.deps.db, h.deps.keyring, [
			"127.0.0.1",
			"localhost",
			"control.example.com",
		]);
		expect(withHost.server.certPem).not.toBe(before.server.certPem);
		expect(withHost.caSha256).toBe(before.caSha256);
		expect(new X509Certificate(withHost.server.certPem).subjectAltName).toContain(
			"DNS:control.example.com",
		);
		const unchanged = await ensurePki(h.deps.db, h.deps.keyring, [
			"control.example.com",
			"localhost",
			"127.0.0.1",
		]);
		expect(unchanged.server.certPem).toBe(withHost.server.certPem);
		const nearExpiry = await ensurePki(
			h.deps.db,
			h.deps.keyring,
			["control.example.com", "localhost", "127.0.0.1"],
			new Date(Date.now() + 340 * 24 * 3600 * 1000),
		);
		expect(nearExpiry.server.certPem).not.toBe(withHost.server.certPem);
	});

	it("refuses to replace a half-present CA", async () => {
		await h.deps.db.delete(instanceSecret).where(eq(instanceSecret.name, "pki.ca_key"));
		await expect(ensurePki(h.deps.db, h.deps.keyring, ["127.0.0.1"])).rejects.toThrow(
			/half present/,
		);
	});
});

describe("enrollment", () => {
	let env: Env;
	beforeAll(async () => {
		env = await setup();
	});
	afterAll(async () => {
		await teardown(env);
	});

	it("serves a leaf+CA chain, enrolls an agent and records the node and its audit entry", async () => {
		const token = await env.mint("build-server");
		const join = parseJoin(token);
		expect(join.gateway).toBe(env.url);
		expect(join.caSha256).toBe(env.gw.caSha256);
		const id = await enrollAgent(token);

		const row = await env.nodeRow(id.agentId);
		expect(row).toMatchObject({
			name: "build-server",
			status: "pending",
			runtime: "docker",
			hostname: "test-host",
		});
		expect(row?.certFingerprint).toBe(sha256Hex(new X509Certificate(id.certPem).raw));
		const days = ((row?.certExpiresAt?.getTime() ?? 0) - Date.now()) / 86_400_000;
		expect(days).toBeGreaterThan(363);
		expect(days).toBeLessThanOrEqual(366);

		expect(agentIdFromCertificate(id.certPem)).toBe(id.agentId);
		expect(await certificateIsSignedBy(id.certPem, id.caPem)).toBe(true);
		expect(new X509Certificate(id.caPem).fingerprint256.replaceAll(":", "").toLowerCase()).toBe(
			join.caSha256,
		);
		expect(id.signingPublicKeyPem).toContain("PUBLIC KEY");

		const tokenRow = (
			await env.h.deps.db
				.select()
				.from(enrollToken)
				.where(eq(enrollToken.tokenHash, sha256Hex(join.secret)))
		)[0];
		expect(tokenRow?.usedAt).toBeInstanceOf(Date);
		expect(tokenRow?.usedByNodeId).toBe(id.agentId);

		const audit = await env.h.deps.db
			.select()
			.from(auditLog)
			.where(and(eq(auditLog.action, "node.enroll"), eq(auditLog.resourceId, id.agentId)));
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ actorType: "agent", actorId: id.agentId });
		expect(JSON.stringify(audit[0])).not.toContain(join.secret);
		expect((await env.owner.caller.node.get({ id: id.agentId })).status).toBe("pending");
	});

	it("rejects a reused token, a wrong secret and an expired token with the same generic 401", async () => {
		const token = await env.mint("one-shot");
		await enrollAgent(token);
		await expect(enrollAgent(token)).rejects.toThrow(/401.*Invalid or expired join token/);

		const fresh = await env.mint("wrong-secret");
		const join = parseJoin(fresh);
		const ca = await pinnedCaPem(join.enrollUrl, join.caSha256);
		const csr = await createCsr("x");
		const wrong = await postJson(
			join.enrollUrl,
			{ secret: "w".repeat(43), csrPem: csr.csrPem, hostname: "h", runtime: "docker" },
			{ ca },
		);
		expect(wrong.status).toBe(401);

		const expired = await env.mint("expired");
		await env.h.deps.db
			.update(enrollToken)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(enrollToken.tokenHash, sha256Hex(parseJoin(expired).secret)));
		await expect(enrollAgent(expired)).rejects.toThrow(/401/);
		const row = await env.h.deps.db.select().from(node).where(eq(node.name, "expired"));
		expect(row).toHaveLength(0);
	});

	it("does not spend the token on a CSR with a bad signature or a runtime mismatch", async () => {
		const token = await env.mint("careful");
		const join = parseJoin(token);
		const ca = await pinnedCaPem(join.enrollUrl, join.caSha256);
		const { csrPem } = await createCsr("x");
		const der = Buffer.from(csrPem.replace(/-----[A-Z ]+-----|\s/g, ""), "base64");
		der[der.length - 1] = (der[der.length - 1] ?? 0) ^ 0xff;
		const tampered = `-----BEGIN CERTIFICATE REQUEST-----\n${der.toString("base64")}\n-----END CERTIFICATE REQUEST-----\n`;
		const bad = await postJson(
			join.enrollUrl,
			{ secret: join.secret, csrPem: tampered, hostname: "h", runtime: "docker" },
			{ ca },
		);
		expect(bad.status).toBe(400);
		const garbage = await postJson(
			join.enrollUrl,
			{ secret: join.secret, csrPem: "not a csr", hostname: "h", runtime: "docker" },
			{ ca },
		);
		expect(garbage.status).toBe(400);
		const mismatch = await postJson(
			join.enrollUrl,
			{ secret: join.secret, csrPem, hostname: "h", runtime: "kubernetes" },
			{ ca },
		);
		expect(mismatch.status).toBe(400);
		expect(String(mismatch.json.message)).toContain("docker");
		// None of that consumed the token.
		const id = await enrollAgent(token);
		expect(id.agentId).toMatch(/^nod_/);
	});

	it("lets exactly one of several racing enrollments win", async () => {
		const token = await env.mint("race");
		const results = await Promise.allSettled(Array.from({ length: 5 }, () => enrollAgent(token)));
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(await env.h.deps.db.select().from(node).where(eq(node.name, "race"))).toHaveLength(1);
	});

	it("gives a second node with the same label a unique name", async () => {
		await enrollAgent(await env.mint("twin"));
		await enrollAgent(await env.mint("twin"));
		const names = (await env.h.deps.db.select({ name: node.name }).from(node))
			.map((n) => n.name)
			.filter((n) => n.startsWith("twin"));
		expect(new Set(names).size).toBe(2);
	});

	it("answers malformed, oversized and wrongly routed requests without leaking details", async () => {
		const join = parseJoin(await env.mint("probe"));
		const ca = await pinnedCaPem(join.enrollUrl, join.caSha256);
		expect((await postJson(join.enrollUrl, { secret: "short" }, { ca })).status).toBe(400);
		expect((await postJson(join.enrollUrl, { pad: "x".repeat(40_000) }, { ca })).status).toBe(413);
		expect((await postJson(`${env.url}/nope`, {}, { ca })).status).toBe(404);
	});
});

describe("enrollment rate limit", () => {
	let env: Env;
	beforeAll(async () => {
		env = await setup({ enrollPerMinute: 3 });
	});
	afterAll(async () => {
		await teardown(env);
	});

	it("throttles enroll attempts per IP", async () => {
		const ca = await pinnedCaPem(`${env.url}/agent/enroll`, env.gw.caSha256);
		const csr = await createCsr("x");
		const attempt = () =>
			postJson(
				`${env.url}/agent/enroll`,
				{ secret: "z".repeat(43), csrPem: csr.csrPem, hostname: "h", runtime: "docker" },
				{ ca },
			);
		const statuses = [];
		for (let i = 0; i < 4; i++) statuses.push((await attempt()).status);
		expect(statuses).toEqual([401, 401, 401, 429]);
	});
});

describe("agent connections", () => {
	let env: Env;
	const open: AgentSocket[] = [];
	const track = <T extends AgentSocket>(s: T): T => {
		open.push(s);
		return s;
	};
	beforeAll(async () => {
		env = await setup({ helloTimeoutMs: 600, pingIntervalMs: 200 });
	});
	afterAll(async () => {
		for (const s of open) s.ws.terminate();
		await teardown(env);
	});

	const status = async (id: string) => (await env.nodeRow(id))?.status;

	it("accepts a CA-signed certificate, marks the node online and prepares it automatically once", async () => {
		const id = await env.enroll("prepared");
		const socket = track(await connectOk(env.url, id));
		await waitUntil(() => env.gw.hub.isOnline(id.agentId), "the node to come online");
		await waitUntil(
			async () => (await env.owner.caller.node.get({ id: id.agentId })).prepare?.ok === true,
			"node.prepare to finish",
		);

		const [prepare] = socket.commandsOf("node.prepare");
		expect(prepare?.op).toMatchObject({
			kind: "node.prepare",
			ingress: { httpPort: 8088, httpsPort: 8443 },
		});
		expect(socket.rejected).toEqual([]);
		const dto = await env.owner.caller.node.get({ id: id.agentId });
		expect(dto).toMatchObject({
			status: "online",
			hostname: "test-host",
			agentVersion: "0.0.0-test",
		});
		expect(dto.capabilities).toContain("ingress");
		expect(dto.info).toMatchObject({ cpus: 4, os: "linux" });
		expect(dto.info).not.toHaveProperty("prepare");

		socket.ws.close();
		await waitUntil(async () => (await status(id.agentId)) === "offline", "the node to go offline");
		expect(env.gw.hub.isOnline(id.agentId)).toBe(false);
		expect((await env.owner.caller.node.get({ id: id.agentId })).status).toBe("offline");

		const again = track(await connectOk(env.url, id));
		await waitUntil(() => env.gw.hub.isOnline(id.agentId), "reconnect");
		await new Promise((r) => setTimeout(r, 300));
		expect(again.commandsOf("node.prepare")).toHaveLength(0);
		expect((await env.owner.caller.node.get({ id: id.agentId })).prepare?.ok).toBe(true);
	});

	it("records a failed preparation and retries it on the next connection", async () => {
		const id = await env.enroll("flaky-prepare");
		const first = await connectAgent(env.url, id, { autoHello: false });
		if (!first.ok) throw new Error("connect failed");
		track(first.socket);
		first.socket.handler = (op) => {
			if (op.kind === "node.prepare") throw new AppError("RUNTIME_ERROR", "port 8088 is in use");
			return {};
		};
		first.socket.hello();
		await waitUntil(
			async () => (await env.owner.caller.node.get({ id: id.agentId })).prepare?.ok === false,
			"the failure to be recorded",
		);
		expect((await env.owner.caller.node.get({ id: id.agentId })).prepare?.error).toContain(
			"port 8088",
		);
		first.socket.ws.close();
		await waitUntil(() => !env.gw.hub.isOnline(id.agentId), "offline");

		const second = track(await connectOk(env.url, id));
		await waitUntil(() => second.commandsOf("node.prepare").length === 1, "a retried prepare");
		await waitUntil(
			async () => (await env.owner.caller.node.get({ id: id.agentId })).prepare?.ok === true,
			"success",
		);
	});

	it("refuses a certificate from a rogue CA, no certificate, and an unknown or revoked node", async () => {
		const id = await env.enroll("victim");
		const rogueCa = await createCertificateAuthority({ commonName: "Rogue CA" });
		const csr = await createCsr("x");
		const rogueCert = await signAgentCertificate({
			caCertPem: rogueCa.certPem,
			caKeyPem: rogueCa.privateKeyPem,
			csrPem: csr.csrPem,
			agentId: id.agentId,
		});
		const rogue = await connectAgent(env.url, id, { cert: rogueCert, key: csr.privateKeyPem });
		expect(rogue.ok).toBe(false);
		expect(env.gw.hub.isOnline(id.agentId)).toBe(false);

		const bare = await connectAgent(env.url, id, { cert: null, key: null });
		expect(bare).toMatchObject({ ok: false, status: 401 });

		// A certificate we signed for an id with no node row (as after a delete) is refused too.
		const ghostId = "nod_ghost";
		const ghostCsr = await createCsr("x");
		const pki = await ensurePki(env.h.deps.db, env.h.deps.keyring, ["127.0.0.1", "localhost"]);
		const ghostCert = await signAgentCertificate({
			caCertPem: pki.caCertPem,
			caKeyPem: pki.caKeyPem,
			csrPem: ghostCsr.csrPem,
			agentId: ghostId,
		});
		const ghost = await connectAgent(env.url, id, { cert: ghostCert, key: ghostCsr.privateKeyPem });
		expect(ghost).toMatchObject({ ok: false, status: 403 });

		await env.owner.caller.node.revoke({ id: id.agentId });
		expect(await connectAgent(env.url, id)).toMatchObject({ ok: false, status: 403 });
		expect((await env.owner.caller.node.get({ id: id.agentId })).status).toBe("revoked");
	});

	it("closes a live connection immediately when the node is revoked or deleted", async () => {
		const a = await env.enroll("revoked-live");
		const sa = track(await connectOk(env.url, a));
		await waitUntil(() => env.gw.hub.isOnline(a.agentId), "online");
		await env.owner.caller.node.revoke({ id: a.agentId });
		expect((await sa.waitClosed()).code).toBe(1008);
		expect(env.gw.hub.isOnline(a.agentId)).toBe(false);
		expect(await status(a.agentId)).toBe("revoked");

		const b = await env.enroll("deleted-live");
		const sb = track(await connectOk(env.url, b));
		await waitUntil(() => env.gw.hub.isOnline(b.agentId), "online");
		await env.owner.caller.node.delete({ id: b.agentId });
		await sb.waitClosed();
		expect(await connectAgent(env.url, b)).toMatchObject({ ok: false, status: 403 });
	});

	it("closes the connection when hello does not arrive in time or the first frame is not hello", async () => {
		const silent = await env.enroll("silent");
		const s1 = track(await connectOk(env.url, silent, { autoHello: false }));
		expect((await s1.waitClosed()).code).toBe(1008);
		expect(env.gw.hub.isOnline(silent.agentId)).toBe(false);

		const eager = await env.enroll("eager");
		const s2 = track(await connectOk(env.url, eager, { autoHello: false }));
		s2.heartbeat();
		expect(await s2.waitClosed()).toMatchObject({ code: 1008, reason: "expected hello first" });
	});

	it("closes on malformed frames, a mismatching hello, a wrong runtime and a duplicate hello", async () => {
		const cases: Array<[string, (s: AgentSocket, id: Identity) => void, string]> = [
			["not json", (s) => s.send("{nope"), "frame is not JSON"],
			["unknown message", (s) => s.send({ type: "wat" }), "frame failed validation"],
			["bad field", (s) => s.send({ type: "heartbeat", ts: "x" }), "frame failed validation"],
			[
				"binary",
				(s) => s.ws.send(Buffer.from([1, 2, 3])),
				"binary frames are not part of the protocol",
			],
			[
				"other agent id",
				(s, id) => s.hello({ agentId: `${id.agentId}x` }),
				"hello agent id does not match the certificate",
			],
			[
				"wrong runtime",
				(s) => s.hello({ runtime: "kubernetes" }),
				"hello runtime does not match the enrolled node",
			],
		];
		for (const [name, act, reason] of cases) {
			const id = await env.enroll(`bad-${name.replaceAll(" ", "-")}`);
			const s = track(await connectOk(env.url, id, { autoHello: false }));
			act(s, id);
			expect(await s.waitClosed(), name).toMatchObject({ code: 1008, reason });
			expect(env.gw.hub.isOnline(id.agentId), name).toBe(false);
		}
		const id = await env.enroll("dup-hello");
		const s = track(await connectOk(env.url, id));
		await waitUntil(() => env.gw.hub.isOnline(id.agentId), "online");
		s.hello();
		expect(await s.waitClosed()).toMatchObject({ code: 1008, reason: "duplicate hello" });
		await waitUntil(() => !env.gw.hub.isOnline(id.agentId), "offline after violation");
	});

	it("keeps a single live socket per node: a new connection replaces the old one", async () => {
		const id = await env.enroll("replaced");
		const first = track(await connectOk(env.url, id));
		await waitUntil(() => env.gw.hub.isOnline(id.agentId), "first online");
		const second = track(await connectOk(env.url, id));
		expect((await first.waitClosed()).code).toBe(1000);
		await new Promise((r) => setTimeout(r, 300));
		expect(env.gw.hub.isOnline(id.agentId)).toBe(true);
		expect(await status(id.agentId)).toBe("online");
		await expect(env.gw.hub.call(id.agentId, { kind: "node.inspect" })).resolves.toEqual({});
		expect(second.commandsOf("node.inspect")).toHaveLength(1);
		expect(first.commandsOf("node.inspect")).toHaveLength(0);
	});

	it("drops an agent that stops answering pings and marks it offline", async () => {
		const id = await env.enroll("ghosting");
		const s = track(await connectOk(env.url, id));
		await waitUntil(() => env.gw.hub.isOnline(id.agentId), "online");
		s.ws.pause();
		await waitUntil(
			async () => (await status(id.agentId)) === "offline",
			"the node to be marked offline",
			8000,
		);
		expect(env.gw.hub.isOnline(id.agentId)).toBe(false);
		s.ws.terminate();
	});

	it("marks nodes offline at startup after an unclean stop", async () => {
		const id = await env.enroll("crashed");
		await env.h.deps.db.update(node).set({ status: "online" }).where(eq(node.id, id.agentId));
		const second = await startGateway(env.h.deps, { config: { port: await freePort() } });
		expect(await status(id.agentId)).toBe("offline");
		// startGateway installed its own hub; put the original back for the remaining tests.
		await second.close();
	});
});

describe("hub over a real connection", () => {
	let env: Env;
	let id: Identity;
	let sock: AgentSocket;
	let svcId: string;
	beforeAll(async () => {
		env = await setup({ helloTimeoutMs: 5000 });
		id = await env.enroll("hub-node");
		sock = await connectOk(env.url, id);
		await waitUntil(() => env.gw.hub.isOnline(id.agentId), "online");
		await waitUntil(() => sock.commandsOf("node.prepare").length === 1, "auto prepare");
		const project = await env.owner.caller.project.create({ name: "Hub placement" });
		const environment = await env.owner.caller.environment.create({
			projectId: project.id,
			name: "Prod",
		});
		svcId = (
			await env.owner.caller.service.create({
				environmentId: environment.id,
				name: "w1",
				spec: sampleSpec(id.agentId),
			})
		).id;
	});
	afterAll(async () => {
		sock.ws.terminate();
		await teardown(env);
	});

	it("signs the parsed op so defaults are covered and a real verifier accepts it", async () => {
		sock.handler = () => ({ streamId: "str_x" });
		// `tail` and `follow` are omitted on purpose: the schema fills them in before signing.
		const op = { kind: "stream.logs", streamId: "str_x", ref: ref() } as unknown as Op;
		await env.gw.hub.call(id.agentId, op);
		const cmd = sock.commandsOf("stream.logs").at(-1);
		expect(cmd?.op).toMatchObject({ tail: 200, follow: true });
		expect(cmd?.agentId).toBe(id.agentId);
		expect(cmd ? cmd.expiresAt - cmd.issuedAt : 0).toBe(60_000);
		expect(sock.rejected).toEqual([]);
	});

	it("returns result data, maps agent errors to RUNTIME_ERROR and times out silent agents", async () => {
		sock.handler = () => ({ engine: "docker", version: "27" });
		await expect(env.gw.hub.call(id.agentId, { kind: "node.inspect" })).resolves.toEqual({
			engine: "docker",
			version: "27",
		});

		sock.handler = () => {
			throw new AppError("POLICY_VIOLATION", "image tag latest is blocked");
		};
		const err = await env.gw.hub
			.call(id.agentId, { kind: "node.inspect" })
			.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AppError);
		expect(err).toMatchObject({
			code: "RUNTIME_ERROR",
			message: "image tag latest is blocked",
			details: { agentCode: "POLICY_VIOLATION" },
		});

		sock.handler = () => SILENT;
		const started = Date.now();
		const timeout = await env.gw.hub
			.call(id.agentId, { kind: "node.inspect" }, { timeoutMs: 250 })
			.catch((e: unknown) => e);
		expect(timeout).toMatchObject({ code: "AGENT_TIMEOUT" });
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it("fails fast for unknown nodes and fails in-flight calls when the socket drops", async () => {
		await expect(env.gw.hub.call("nod_missing", { kind: "node.inspect" })).rejects.toMatchObject({
			code: "AGENT_OFFLINE",
		});

		const other = await env.enroll("drops-midway");
		const s = await connectOk(env.url, other);
		await waitUntil(() => env.gw.hub.isOnline(other.agentId), "online");
		s.handler = () => SILENT;
		const pending = env.gw.hub.call(other.agentId, { kind: "node.inspect" }, { timeoutMs: 20_000 });
		await waitUntil(() => s.commandsOf("node.inspect").length === 1, "the command to arrive");
		s.ws.terminate();
		await expect(pending).rejects.toMatchObject({ code: "AGENT_OFFLINE" });
	});

	it("aborts a call when its signal fires", async () => {
		sock.handler = () => SILENT;
		const controller = new AbortController();
		const call = env.gw.hub.call(
			id.agentId,
			{ kind: "node.inspect" },
			{ signal: controller.signal, timeoutMs: 20_000 },
		);
		setTimeout(() => controller.abort(), 50);
		await expect(call).rejects.toMatchObject({ name: "AbortError" });
	});

	it("routes release logs to the call that owns the release", async () => {
		sock.handler = (op) => {
			if (op.kind !== "workload.release") return {};
			const log = (releaseId: string, line: string) =>
				sock.send({ type: "event", event: "release.log", releaseId, ts: Date.now(), line });
			log(op.releaseId, "migrating");
			log("rel_other", "not mine");
			log(op.releaseId, "done");
			return { exitCode: 0, timedOut: false, durationMs: 3 };
		};
		const lines: string[] = [];
		const result = await env.gw.hub.call(
			id.agentId,
			{
				kind: "workload.release",
				releaseId: "rel_mine",
				workload: {
					workloadId: svcId,
					revisionId: "rev_1",
					orgSlug: "o",
					projectSlug: "p",
					environmentSlug: "e",
					name: "web",
					image: "registry.local/app:1",
					spec: {},
				},
				command: ["npm", "run", "migrate"],
				timeoutSec: 60,
			} as unknown as Op,
			{ onEvent: (e) => e.event === "release.log" && lines.push(e.line) },
		);
		expect(result).toEqual({ exitCode: 0, timedOut: false, durationMs: 3 });
		expect(lines).toEqual(["migrating", "done"]);
	});

	it("routes build logs to the call that owns the build and workload status to listeners once per change", async () => {
		sock.handler = (op) => {
			if (op.kind !== "build.run") return {};
			for (const line of ["cloning", "building"]) {
				sock.send({ type: "event", event: "build.log", buildId: op.buildId, ts: Date.now(), line });
			}
			sock.send({
				type: "event",
				event: "build.log",
				buildId: "bld_other",
				ts: Date.now(),
				line: "not mine",
			});
			return { imageRef: "registry.local/app@sha256:abc" };
		};
		const lines: string[] = [];
		const result = await env.gw.hub.call(
			id.agentId,
			{
				kind: "build.run",
				buildId: "bld_mine",
				repoUrl: "https://git.example.com/acme/app.git",
				ref: "main",
				rootDir: ".",
				build: { type: "dockerfile", dockerfilePath: "Dockerfile", buildArgs: {} },
				imageRef: "registry.local/app:1",
				timeoutSec: 60,
			} as unknown as Op,
			{ onEvent: (e) => e.event === "build.log" && lines.push(e.line) },
		);
		expect(result).toEqual({ imageRef: "registry.local/app@sha256:abc" });
		expect(lines).toEqual(["cloning", "building"]);

		const seen: string[] = [];
		const off = env.gw.hub.onWorkloadStatus((nodeId, s) =>
			seen.push(`${nodeId === id.agentId}:${s.phase}:${s.readyReplicas}`),
		);
		const status = (phase: string, readyReplicas: number) => ({
			workloadId: svcId,
			phase,
			readyReplicas,
			desiredReplicas: 1,
			updatedAt: new Date().toISOString(),
		});
		sock.heartbeat({ statuses: [status("starting", 0)] });
		sock.heartbeat({ statuses: [status("starting", 0)] });
		sock.send({ type: "event", event: "workload.status", status: status("running", 1) });
		sock.heartbeat({ statuses: [status("running", 1)] });
		await waitUntil(() => seen.length >= 2, "status notifications");
		await new Promise((r) => setTimeout(r, 200));
		off();
		expect(seen).toEqual(["true:starting:0", "true:running:1"]);
		expect(env.gw.hub.latestStatuses(id.agentId).find((s) => s.workloadId === svcId)?.phase).toBe(
			"running",
		);
	});

	it("multiplexes log and exec streams with input, resize, close and end", async () => {
		sock.handler = (op) => ("streamId" in op ? { streamId: op.streamId } : {});
		const logs: string[] = [];
		const shell: string[] = [];
		const ends: string[] = [];
		const logStream = await env.gw.hub.openStream(
			id.agentId,
			{ kind: "stream.logs", streamId: "str_logs", ref: ref(), tail: 10, follow: true },
			{ onData: (c, d) => logs.push(`${c}:${d}`), onEnd: (r) => ends.push(`logs:${r}`) },
		);
		const execStream = await env.gw.hub.openStream(
			id.agentId,
			{
				kind: "stream.exec",
				streamId: "str_exec",
				ref: ref(),
				command: ["sh"],
				cols: 80,
				rows: 24,
			},
			{ onData: (c, d) => shell.push(`${c}:${d}`), onEnd: (r) => ends.push(`exec:${r}`) },
		);
		const data = (streamId: string, seq: number, channel: string, text: string) =>
			sock.send({ type: "event", event: "stream.data", streamId, seq, channel, data: text });
		data("str_logs", 0, "stdout", "line 1\n");
		data("str_exec", 0, "stdout", "$ ");
		data("str_logs", 1, "stderr", "warn\n");
		data("str_other", 0, "stdout", "nobody listens");
		await waitUntil(() => logs.length === 2 && shell.length === 1, "stream data");
		expect(logs).toEqual(["stdout:line 1\n", "stderr:warn\n"]);
		expect(shell).toEqual(["stdout:$ "]);

		execStream.write("ls\n");
		execStream.resize(100, 40);
		await waitUntil(() => sock.control.length === 2, "stream input frames");
		expect(sock.control).toEqual([
			{ type: "stream.input", streamId: "str_exec", data: "ls\n" },
			{ type: "stream.resize", streamId: "str_exec", cols: 100, rows: 40 },
		]);

		await expect(
			env.gw.hub.openStream(
				id.agentId,
				{ kind: "stream.logs", streamId: "str_logs", ref: ref(), tail: 1, follow: true },
				{ onData: () => undefined, onEnd: () => undefined },
			),
		).rejects.toMatchObject({ code: "CONFLICT" });

		execStream.close();
		execStream.close();
		await waitUntil(() => sock.commandsOf("stream.close").length === 1, "stream.close command");
		expect(sock.commandsOf("stream.close")[0]?.op).toMatchObject({ streamId: "str_exec" });
		data("str_exec", 1, "stdout", "after close");
		sock.send({ type: "event", event: "stream.end", streamId: "str_logs", reason: "completed" });
		await waitUntil(() => ends.includes("logs:completed"), "stream end");
		sock.send({ type: "event", event: "stream.end", streamId: "str_logs", reason: "again" });
		await new Promise((r) => setTimeout(r, 100));
		expect(shell).toEqual(["stdout:$ "]);
		expect(ends).toEqual(["exec:closed", "logs:completed"]);
		logStream.close();
	});

	it("ends open streams with 'connection lost' when the node disconnects", async () => {
		const other = await env.enroll("streams-drop");
		const s = await connectOk(env.url, other);
		await waitUntil(() => env.gw.hub.isOnline(other.agentId), "online");
		s.handler = (op) => ("streamId" in op ? { streamId: op.streamId } : {});
		const ends: string[] = [];
		await env.gw.hub.openStream(
			other.agentId,
			{ kind: "stream.logs", streamId: "str_d", ref: ref(), tail: 1, follow: true },
			{ onData: () => undefined, onEnd: (r) => ends.push(r) },
		);
		s.ws.terminate();
		await waitUntil(() => ends.length === 1, "stream end");
		expect(ends).toEqual(["connection lost"]);
	});
});

describe("agent inbound limits", () => {
	// A database restore printed a few hundred lines in a millisecond, the gateway closed the node's connection with
	// "too many messages per second", and the import failed with the target already emptied. An agent that sends
	// faster than the limit is read more slowly instead; this runs on a real socket because the slowing is TCP's.
	it("reads a flooding agent more slowly and loses neither its lines, its result nor its connection", async () => {
		const env = await setup({ helloTimeoutMs: 5000, maxFramesPerSecond: 400 });
		try {
			const id = await env.enroll("chatty");
			const sock = await connectOk(env.url, id);
			await waitUntil(() => env.gw.hub.isOnline(id.agentId), "online");
			const total = 1500;
			sock.handler = (op) => {
				if (op.kind !== "job.import") return {};
				for (let i = 0; i < total; i++) {
					sock.send({ type: "event", event: "job.log", jobId: op.jobId, ts: i, line: `line ${i}` });
				}
				return {
					exitCode: 0,
					timedOut: false,
					canceled: false,
					durationMs: 1,
					results: [],
					volume: null,
				};
			};
			const lines: string[] = [];
			const startedAt = Date.now();
			const result = await env.gw.hub.call(
				id.agentId,
				{
					kind: "job.import",
					jobId: "dbi_flood-import",
					phase: "import",
					ref: ref("db"),
					image: `postgres:17.12@sha256:${"a".repeat(64)}`,
					command: ["true"],
					env: {},
					workVolume: false,
					memoryMiB: 512,
					timeoutSec: 60,
				},
				{ onEvent: (e) => e.event === "job.log" && lines.push(e.line) },
			);
			expect(result).toMatchObject({ exitCode: 0 });
			expect(lines).toHaveLength(total);
			expect(lines[0]).toBe("line 0");
			expect(lines.at(-1)).toBe(`line ${total - 1}`);
			// One second of burst, then the limit: the last frames cannot have arrived at once.
			expect(Date.now() - startedAt).toBeGreaterThan(1500);
			expect(sock.closed).toBeNull();
			expect(env.gw.hub.isOnline(id.agentId)).toBe(true);
			// The link still carries commands afterwards.
			sock.handler = () => ({ ok: true });
			expect(await env.gw.hub.call(id.agentId, { kind: "node.inspect" })).toEqual({ ok: true });
		} finally {
			await teardown(env);
		}
	}, 30_000);

	it("keeps statuses only for services placed on the reporting node", async () => {
		const env = await setup({ helloTimeoutMs: 5000 });
		try {
			const mine = await env.enroll("mine");
			const theirs = await env.enroll("theirs");
			const sock = await connectOk(env.url, mine);
			await waitUntil(() => env.gw.hub.isOnline(mine.agentId), "online");
			const project = await env.owner.caller.project.create({ name: "Placement" });
			const environment = await env.owner.caller.environment.create({
				projectId: project.id,
				name: "Prod",
			});
			const create = async (name: string, nodeId: string) =>
				(
					await env.owner.caller.service.create({
						environmentId: environment.id,
						name,
						spec: sampleSpec(nodeId),
					})
				).id;
			const own = await create("own", mine.agentId);
			const foreign = await create("foreign", theirs.agentId);
			const status = (workloadId: string) => ({
				workloadId,
				phase: "running",
				readyReplicas: 1,
				desiredReplicas: 1,
				updatedAt: new Date().toISOString(),
			});
			sock.heartbeat({ statuses: [status(foreign), status("svc_made_up"), status(own)] });
			sock.send({ type: "event", event: "workload.status", status: status(foreign) });
			await waitUntil(
				() => env.gw.hub.latestStatuses(mine.agentId).some((s) => s.workloadId === own),
				"own status",
			);
			expect(env.gw.hub.latestStatuses(mine.agentId).map((s) => s.workloadId)).toEqual([own]);
			expect(env.gw.hub.latestStatuses(theirs.agentId)).toEqual([]);
			sock.ws.terminate();
		} finally {
			await teardown(env);
		}
	});
});
