import { createHash } from "node:crypto";
import { request } from "node:https";
import { AGENT_ROUTES, UPLOAD_GRANT_MAX_DOWNLOADS } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enrollAgent, freePort, type Identity } from "../../../test/agent-client";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import { type RunningGateway, startGateway } from "../gateway";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import {
	appendPart,
	completeDump,
	consumeDumpGrant,
	createDumpGrant,
	type DumpRow,
	openDump,
	revokeDumpGrant,
} from "./dump-store";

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

const BYTES = Buffer.from(
	`--\n-- PostgreSQL database dump\n--\n\n-- Dumped from database version 16.4\n\n${"INSERT INTO a VALUES (1);\n".repeat(4000)}`,
);

describe("GET /agent/dump/:grant", () => {
	let h: Harness;
	let owner: Actor;
	let gw: RunningGateway;
	let url: string;
	let nodeA: Identity;
	let nodeB: Identity;
	let envId: string;
	let serviceId: string;
	let dump: DumpRow;

	const idOf = (id: Identity): Tls => ({ ca: id.caPem, cert: id.certPem, key: id.keyPem });
	const grantUrl = (grantId: string) => `${url}${AGENT_ROUTES.dump}/${grantId}`;
	const grantFor = (node: Identity) =>
		createDumpGrant(h.deps.db, h.deps.config, { dumpId: dump.id, nodeId: node.agentId });
	const open = async () =>
		(
			await openDump(h.deps.db, {
				organizationId: owner.orgId,
				serviceId,
				createdBy: owner.userId,
				filename: "shop.sql",
			})
		).row;

	beforeAll(async () => {
		const port = await freePort();
		url = `https://127.0.0.1:${port}`;
		h = await createHarness({ WCWS_GATEWAY_URL: url });
		const orgId = await h.createOrg("Dump downloads");
		owner = await h.addUser(orgId, "owner");
		gw = await startGateway(h.deps, { enrollPerMinute: 1000 });
		const token = async (name: string) =>
			(await owner.caller.node.createEnrollToken({ name, runtime: "docker" })).token;
		nodeA = await enrollAgent(await token("db-node"));
		nodeB = await enrollAgent(await token("other-node"));

		setDeployEngine(new RecordingEngine(h.db.db));
		const project = await owner.caller.project.create({ name: "Shop" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
		serviceId = (
			await owner.caller.database.create({
				environmentId: envId,
				nodeId: await h.addNode(orgId),
				engine: "postgres",
				name: "shop-db",
			})
		).id;
		const opened = await open();
		const stored = await appendPart(
			h.deps.db,
			h.deps.config,
			opened,
			0,
			new Response(BYTES).body as ReadableStream<Uint8Array>,
			BYTES.length,
		);
		const completed = await completeDump(h.deps.db, h.deps.config, {
			...opened,
			sizeBytes: BYTES.length,
		});
		if (!stored.ok || !completed.ok) throw new Error("the dump was not stored");
		dump = opened;
	});
	afterAll(async () => {
		setDeployEngine(null);
		await gw.close();
		await h.close();
	});

	it("streams the dump to the node the grant was issued for, with its digest", async () => {
		const ref = await grantFor(nodeA);
		expect(ref).toMatchObject({
			sizeBytes: BYTES.length,
			sha256: createHash("sha256").update(BYTES).digest("hex"),
		});
		const res = await get(grantUrl(ref.grantId), idOf(nodeA));
		expect(res.status).toBe(200);
		expect(res.headers["content-length"]).toBe(String(BYTES.length));
		expect(res.headers["x-wcws-sha256"]).toBe(ref.sha256);
		expect(res.body.equals(BYTES)).toBe(true);
	});

	it("is useless to another node and without the node's certificate", async () => {
		const ref = await grantFor(nodeA);
		const stolen = await get(grantUrl(ref.grantId), idOf(nodeB));
		expect(stolen.status).toBe(404);
		expect(stolen.body.includes(BYTES.subarray(0, 32))).toBe(false);
		expect((await get(grantUrl(ref.grantId), { ca: nodeA.caPem })).status).toBe(401);
		expect((await get(grantUrl(ref.grantId), idOf(nodeA), "POST")).status).toBe(405);
		// Neither refusal spent a download: the rightful node still gets every one of its tries.
		for (let i = 0; i < UPLOAD_GRANT_MAX_DOWNLOADS; i++) {
			expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(200);
		}
		expect((await get(grantUrl(ref.grantId), idOf(nodeA))).status).toBe(404);
	});

	it("has one grant at a time, which ends when the import does", async () => {
		const first = await grantFor(nodeA);
		const second = await grantFor(nodeA);
		expect((await get(grantUrl(first.grantId), idOf(nodeA))).status).toBe(404);
		expect((await get(grantUrl(second.grantId), idOf(nodeA))).status).toBe(200);
		await revokeDumpGrant(h.deps.db, dump.id);
		expect((await get(grantUrl(second.grantId), idOf(nodeA))).status).toBe(404);
	});

	it("never lets racing requests past the download budget", async () => {
		const ref = await grantFor(nodeA);
		const results = await Promise.all(
			Array.from({ length: 8 }, () => consumeDumpGrant(h.deps.db, ref.grantId, nodeA.agentId)),
		);
		expect(results.filter(Boolean)).toHaveLength(UPLOAD_GRANT_MAX_DOWNLOADS);
	});

	it("gives no grant for a dump whose upload has not ended", async () => {
		const { id } = await owner.caller.database.create({
			environmentId: envId,
			nodeId: await h.addNode(owner.orgId),
			engine: "postgres",
			name: "other-db",
		});
		const uploading = (
			await openDump(h.deps.db, {
				organizationId: owner.orgId,
				serviceId: id,
				createdBy: owner.userId,
				filename: null,
			})
		).row;
		expect(
			await codeOf(() =>
				createDumpGrant(h.deps.db, h.deps.config, { dumpId: uploading.id, nodeId: nodeA.agentId }),
			),
		).toBe("NOT_FOUND");
	});
});
