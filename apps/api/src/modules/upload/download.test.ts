import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { request } from "node:https";
import { join } from "node:path";
import { createCertificateAuthority, createCsr, signAgentCertificate } from "@wcws/crypto";
import { node, upload, uploadGrant } from "@wcws/db";
import { AGENT_ROUTES, UPLOAD_GRANT_MAX_DOWNLOADS } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildZip } from "../../../../../packages/archive/test/builders";
import { enrollAgent, freePort, type Identity } from "../../../test/agent-client";
import { type Actor, BASE_URL, createHarness, type Harness } from "../../../test/harness";
import { type RunningGateway, startGateway } from "../gateway";
import { ensurePki } from "../gateway/pki";
import { consumeUploadGrant, createUploadGrant } from "./service";

type Got = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer };

type Tls = { ca: string; cert?: string; key?: string };

/** What the agent does: GET over verified TLS with its client certificate. */
function get(url: string, tls: Tls, method = "GET"): Promise<Got> {
	const { promise, resolve, reject } = Promise.withResolvers<Got>();
	const req = request(
		url,
		{ method, ca: tls.ca, cert: tls.cert, key: tls.key, agent: false },
		(res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.once("end", () =>
				resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
			);
		},
	);
	req.once("error", reject);
	req.end();
	return promise;
}

describe("GET /agent/upload/:grant", () => {
	let h: Harness;
	let owner: Actor;
	let gw: RunningGateway;
	let url: string;
	let nodeA: Identity;
	let nodeB: Identity;
	let bytes: Buffer;
	let uploadId: string;
	let sha256: string;

	const idOf = (id: Identity): Tls => ({ ca: id.caPem, cert: id.certPem, key: id.keyPem });
	const grantUrl = (grantId: string) => `${url}${AGENT_ROUTES.upload}/${grantId}`;
	const grantFor = (node: Identity, over: { deploymentId?: string } = {}) =>
		createUploadGrant(h.deps.db, h.deps.config, {
			organizationId: owner.orgId,
			uploadId,
			nodeId: node.agentId,
			deploymentId: over.deploymentId ?? "dep_download",
		});

	beforeAll(async () => {
		const port = await freePort();
		url = `https://127.0.0.1:${port}`;
		h = await createHarness({ WCWS_GATEWAY_URL: url });
		owner = await h.addUser(await h.createOrg("Downloads"), "owner");
		gw = await startGateway(h.deps, { enrollPerMinute: 1000 });
		const token = async (name: string) =>
			(await owner.caller.node.createEnrollToken({ name, runtime: "docker" })).token;
		nodeA = await enrollAgent(await token("builder-a"));
		nodeB = await enrollAgent(await token("builder-b"));

		bytes = buildZip([
			{ name: "Dockerfile", content: "FROM scratch\n" },
			{ name: "payload.bin", content: "x".repeat(300_000) },
		]);
		const res = await h.app.fetch(
			new Request(`${BASE_URL}/api/uploads`, {
				method: "POST",
				body: bytes,
				headers: { cookie: owner.cookie, origin: BASE_URL },
			}),
		);
		expect(res.status).toBe(201);
		const json = (await res.json()) as { uploadId: string; sha256: string };
		uploadId = json.uploadId;
		sha256 = json.sha256;
	});
	afterAll(async () => {
		await gw.close();
		await h.close();
	});

	it("streams the archive to the node the grant was issued for, with its digest", async () => {
		const ref = await grantFor(nodeA);
		expect(ref).toMatchObject({ sha256, sizeBytes: bytes.length, format: "zip" });
		expect(ref.grantId).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const res = await get(grantUrl(ref.grantId), idOf(nodeA));
		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toBe("application/octet-stream");
		expect(res.headers["content-length"]).toBe(String(bytes.length));
		expect(res.headers["x-wcws-sha256"]).toBe(sha256);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.body.equals(bytes)).toBe(true);
		expect(createHash("sha256").update(res.body).digest("hex")).toBe(ref.sha256);
	});

	it("is useless to any other node, and a refusal spends nothing", async () => {
		const ref = await grantFor(nodeA);
		const stolen = await get(grantUrl(ref.grantId), idOf(nodeB));
		expect(stolen.status).toBe(404);
		expect(stolen.body.includes(bytes.subarray(0, 16))).toBe(false);
		const [row] = await h.db.db.select().from(uploadGrant).where(eq(uploadGrant.id, ref.grantId));
		expect(row?.downloads).toBe(0);
		// The rightful node still gets it.
		expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(200);
	});

	it("needs the node's mutual TLS identity, not only the grant id", async () => {
		const ref = await grantFor(nodeA);
		expect((await get(grantUrl(ref.grantId), { ca: nodeA.caPem })).status).toBe(401);

		const rogueCa = await createCertificateAuthority({ commonName: "Rogue CA" });
		const csr = await createCsr("x");
		const rogueCert = await signAgentCertificate({
			caCertPem: rogueCa.certPem,
			caKeyPem: rogueCa.privateKeyPem,
			csrPem: csr.csrPem,
			agentId: nodeA.agentId,
		});
		const rogue = await get(grantUrl(ref.grantId), {
			ca: nodeA.caPem,
			cert: rogueCert,
			key: csr.privateKeyPem,
		});
		expect(rogue.status).toBe(401);

		// A certificate of ours for a node that does not exist (deleted) is refused.
		const ghostCsr = await createCsr("x");
		const pki = await ensurePki(h.deps.db, h.deps.keyring, ["127.0.0.1", "localhost"]);
		const ghostCert = await signAgentCertificate({
			caCertPem: pki.caCertPem,
			caKeyPem: pki.caKeyPem,
			csrPem: ghostCsr.csrPem,
			agentId: "nod_ghost",
		});
		const ghost = await get(grantUrl(ref.grantId), {
			ca: nodeA.caPem,
			cert: ghostCert,
			key: ghostCsr.privateKeyPem,
		});
		expect(ghost.status).toBe(403);
		const [row] = await h.db.db.select().from(uploadGrant).where(eq(uploadGrant.id, ref.grantId));
		expect(row?.downloads).toBe(0);
	});

	it("refuses a revoked node even with a live grant", async () => {
		const revoked = await enrollAgent(
			(await owner.caller.node.createEnrollToken({ name: "revoked", runtime: "docker" })).token,
		);
		const ref = await grantFor(revoked);
		await h.db.db.update(node).set({ revokedAt: new Date() }).where(eq(node.id, revoked.agentId));
		expect((await get(grantUrl(ref.grantId), idOf(revoked))).status).toBe(403);
	});

	it("refuses an expired grant", async () => {
		const ref = await grantFor(nodeA);
		await h.db.db
			.update(uploadGrant)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(uploadGrant.id, ref.grantId));
		expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(404);
	});

	it("allows a few retries and then refuses a replay", async () => {
		const ref = await grantFor(nodeA);
		for (let i = 0; i < UPLOAD_GRANT_MAX_DOWNLOADS; i++) {
			expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(200);
		}
		expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(404);
		// The same holds when requests race: exactly the budget gets through.
		const racing = await grantFor(nodeA);
		const results = await Promise.all(
			Array.from({ length: 8 }, () => consumeUploadGrant(h.deps.db, racing.grantId, nodeA.agentId)),
		);
		expect(results.filter(Boolean)).toHaveLength(UPLOAD_GRANT_MAX_DOWNLOADS);
	});

	it("gives nothing away about unknown grants, malformed ids and wrong methods", async () => {
		const unknown = await get(grantUrl("A".repeat(43)), idOf(nodeA));
		expect(unknown.status).toBe(404);
		expect(JSON.parse(unknown.body.toString())).toEqual({ message: "Not found." });
		for (const path of [
			`${AGENT_ROUTES.upload}/short`,
			`${AGENT_ROUTES.upload}/${"A".repeat(43)}/extra`,
			`${AGENT_ROUTES.upload}/..%2F..%2Fetc%2Fpasswd`,
			`${AGENT_ROUTES.upload}`,
		]) {
			expect((await get(`${url}${path}`, idOf(nodeA))).status, path).toBe(404);
		}
		const ref = await grantFor(nodeA);
		expect((await get(grantUrl(ref.grantId), idOf(nodeA), "POST")).status).toBe(405);
		expect((await get(grantUrl(ref.grantId), idOf(nodeA), "DELETE")).status).toBe(405);
	});

	it("does not serve a grant whose upload is gone or whose file was damaged", async () => {
		const ref = await grantFor(nodeA);
		await h.db.db
			.update(upload)
			.set({ sizeBytes: bytes.length + 1 })
			.where(eq(upload.id, uploadId));
		expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(404);
		await h.db.db.update(upload).set({ sizeBytes: bytes.length }).where(eq(upload.id, uploadId));

		const second = await grantFor(nodeA);
		await rm(join(h.dataDir, "uploads", `${uploadId}.bin`));
		expect((await get(grantUrl(second.grantId), idOf(nodeA))).status).toBe(404);
	});
});
