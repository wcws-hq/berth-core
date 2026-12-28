import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditLog, databaseImport, deployment, node } from "@wcws/db";
import { AppError, newId, VERSION } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import { onPlatformEvent, type PlatformEvent } from "../../events";
import { OPERATOR_REFUSAL } from "../../operator";
import { setOutboundFetch } from "../../safe-fetch";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { autoUpdateAgents, consumeAgentUpdateGrant } from "./agents";
import { UPDATE_FILES } from "./files";

const code = (p: Promise<unknown>) => codeOf(() => p);
const URL_TEMPLATE = "https://updates.example.com/{channel}/release.json";
const pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return { pem: publicKey.export({ type: "spki", format: "pem" }).toString(), key: privateKey };
};
const real = pair();
const agentBytes = Buffer.from("agent package");
const manifestText = (version: string, over: Record<string, unknown> = {}) =>
	JSON.stringify({
		schema: 1,
		product: "wcws-control",
		version,
		channel: "stable",
		publishedAt: "2026-01-01T00:00:00.000Z",
		minimumFromVersion: "0.0.0",
		notes: "What changed",
		migrationNotes: "none",
		artifacts: [
			{
				kind: "control",
				name: `berth-control-${version}.tar.gz`,
				size: 10,
				sha256: "a".repeat(64),
			},
			{
				kind: "agent",
				name: `berth-agent-${version}-linux-amd64.tar.gz`,
				size: agentBytes.length,
				sha256: createHash("sha256").update(agentBytes).digest("hex"),
			},
		],
		...over,
	});

/** What the release host serves: path to body (or a status). Replaces the safe fetch for the test. */
let site = new Map<string, string | number>();
let requested: string[] = [];
const serve = (version: string, signer = real, over: Record<string, unknown> = {}) => {
	const text = manifestText(version, over);
	site.set("/stable/release.json", text);
	site.set(
		"/stable/release.json.sig",
		sign(null, Buffer.from(text), signer.key).toString("base64"),
	);
	site.set(`/stable/berth-agent-${version}-linux-amd64.tar.gz`, agentBytes.toString("latin1"));
};
/** Answer the safe fetch from `site`. */
const stubReleaseHost = (): void =>
	setOutboundFetch(async (req) => {
		requested.push(req.url.toString());
		const entry = site.get(req.url.pathname);
		if (entry === undefined) return { status: 404, headers: {}, body: "" };
		if (typeof entry === "number") return { status: entry, headers: {}, body: "" };
		if (req.saveTo) {
			const bytes = Buffer.from(entry, "latin1");
			writeFileSync(req.saveTo, bytes);
			return {
				status: 200,
				headers: {},
				body: "",
				bytes: bytes.length,
				sha256: createHash("sha256").update(bytes).digest("hex"),
			};
		}
		return { status: 200, headers: {}, body: entry };
	});

describe("updates module", () => {
	let h: Harness;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let orgId: string;
	const events: PlatformEvent[] = [];
	let off: () => void;

	beforeAll(async () => {
		const keyDir = join(process.env.TMPDIR ?? "/tmp", `wcws-upd-key-${process.pid}`);
		h = await createHarness({});
		writeFileSync(join(h.dataDir, "release-key.pem"), real.pem);
		(h.deps.config.updates as { keyFile: string }).keyFile = join(h.dataDir, "release-key.pem");
		void keyDir;
		mkdirSync(h.deps.config.updates.dir, { recursive: true });
		orgId = await h.createOrg("Acme");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		off = onPlatformEvent((e) => void events.push(e));
		stubReleaseHost();
	});
	afterEach(() => {
		site = new Map();
		requested = [];
		installHub(null);
	});
	afterAll(async () => {
		setOutboundFetch(null);
		off();
		await h.close();
	});

	it("gates by role: owners and admins read and check, only owners change or install, developers see nothing", async () => {
		await expect(developer.caller.updates.status()).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(developer.caller.updates.check()).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(admin.caller.updates.status()).resolves.toMatchObject({ currentVersion: VERSION });
		await expect(admin.caller.updates.saveSettings({ channel: "beta" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			admin.caller.updates.install({ version: "9.0.0", manifestSha256: "a".repeat(64) }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(admin.caller.updates.updateAgent({ id: "x" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(h.anon.updates.status()).rejects.toBeTruthy();
	});

	it("refuses the owner of an organization that does not run the instance, for every updater procedure, and changes nothing", async () => {
		const tenant = await h.addUser(await h.createOrg("Tenant"), "owner", "tenant");
		const before = await owner.caller.updates.status();
		const refusal = (fn: () => Promise<unknown>) =>
			expect(fn()).rejects.toMatchObject({ code: "FORBIDDEN", message: OPERATOR_REFUSAL });
		await refusal(() => tenant.caller.updates.status());
		await refusal(() => tenant.caller.updates.badge());
		await refusal(() => tenant.caller.updates.check());
		await refusal(() => tenant.caller.updates.agents());
		await refusal(() =>
			tenant.caller.updates.saveSettings({ manifestUrl: "https://attacker.example/release.json" }),
		);
		await refusal(() =>
			tenant.caller.updates.install({ version: "9.0.0", manifestSha256: "a".repeat(64) }),
		);
		await refusal(() => tenant.caller.updates.updateAgent({ id: "x" }));
		expect(requested).toEqual([]);
		expect(await owner.caller.updates.status()).toEqual(before);
	});

	it("refuses manifest URLs that are not plain https DNS names (SSRF guard at the input)", async () => {
		for (const bad of [
			"http://updates.example.com/release.json",
			"https://127.0.0.1/release.json",
			"https://localhost/release.json",
			"https://10.0.0.5/release.json",
			"https://user:pw@updates.example.com/release.json",
			"https://metadata.internal/release.json",
			"https://updates.example.com/release.json?x=1",
			"https://updates.example.com/readme.txt",
		]) {
			await expect(
				owner.caller.updates.saveSettings({ manifestUrl: bad }),
				bad,
			).rejects.toBeTruthy();
		}
		const saved = await owner.caller.updates.saveSettings({ manifestUrl: URL_TEMPLATE });
		expect(saved.settings.manifestUrl).toBe(URL_TEMPLATE);
	});

	it("verifies the signature, caches the release, announces it once and audits the check", async () => {
		serve("99.0.0");
		const o = await owner.caller.updates.check();
		expect(o.release?.version).toBe("99.0.0");
		expect(o.release?.assessment.state).toBe("available");
		expect(requested).toEqual([
			"https://updates.example.com/stable/release.json",
			"https://updates.example.com/stable/release.json.sig",
		]);
		const announced = events.filter((e) => e.kind === "update.available");
		expect(announced).toHaveLength(1);
		expect(announced[0]).toMatchObject({
			organizationId: orgId,
			version: "99.0.0",
			currentVersion: VERSION,
		});
		await owner.caller.updates.check();
		expect(events.filter((e) => e.kind === "update.available")).toHaveLength(1);
		expect(await owner.caller.updates.badge()).toMatchObject({ version: "99.0.0" });
		const rows = await h.db.db.select().from(auditLog).where(eq(auditLog.action, "update.check"));
		expect(rows.length).toBeGreaterThan(0);
	});

	it("refuses a manifest signed by an unpinned key, a missing signature and a tampered body, and keeps the last good cache", async () => {
		serve("99.0.0");
		await owner.caller.updates.check();
		serve("99.1.0", pair());
		expect(await code(owner.caller.updates.check())).toBe("UNPROCESSABLE_CONTENT");
		serve("99.1.0");
		site.delete("/stable/release.json.sig");
		expect(await code(owner.caller.updates.check())).toBe("BAD_REQUEST");
		serve("99.1.0");
		site.set("/stable/release.json", `${site.get("/stable/release.json")}\n `);
		expect(
			await code((await h.addUser(orgId, "owner", `chk${Math.random()}`)).caller.updates.check()),
		).toBe("UNPROCESSABLE_CONTENT");
		const o = await owner.caller.updates.status();
		expect(o.release?.version).toBe("99.0.0");
		expect(o.check.ok).toBe(false);
	});

	it("never offers an older or equal release", async () => {
		serve(VERSION);
		const o = await (await h.addUser(orgId, "owner", `chk${Math.random()}`)).caller.updates.check();
		expect(o.release?.assessment.state).toBe("up-to-date");
		expect(await owner.caller.updates.badge()).toBeNull();
	});

	it("rate limits checks", async () => {
		serve("99.0.0");
		let last = "OK";
		const burst = await h.addUser(orgId, "owner", "burst");
		for (let i = 0; i < 8; i++) last = await code(burst.caller.updates.check());
		expect(last).toBe("TOO_MANY_REQUESTS");
	});

	it("writes a request holding only the version and manifest digest, and only after the host updater registered", async () => {
		const updates = h.deps.config.updates.dir;
		serve("99.0.0");
		const o = await h.addUser(orgId, "owner", "owner2").then((a) => a.caller.updates.check());
		const sha = o.release?.manifestSha256 ?? "";
		const call = (a: Actor) => a.caller.updates.install({ version: "99.0.0", manifestSha256: sha });
		const second = await h.addUser(orgId, "owner", "owner3");
		expect(await code(call(await h.addUser(orgId, "owner", "owner4")))).toBe("CONFLICT");
		writeFileSync(
			join(updates, UPDATE_FILES.updater),
			JSON.stringify({
				schema: 1,
				updaterVersion: VERSION,
				unattended: false,
				registeredAt: new Date().toISOString(),
			}),
		);
		expect(
			await code(
				second.caller.updates.install({ version: "99.0.0", manifestSha256: "b".repeat(64) }),
			),
		).toBe("CONFLICT");
		const r = await call(second);
		const request = JSON.parse(readFileSync(join(updates, UPDATE_FILES.request), "utf8"));
		expect(Object.keys(request).sort()).toEqual([
			"id",
			"manifestSha256",
			"requestedAt",
			"schema",
			"version",
		]);
		expect(request).toMatchObject({ version: "99.0.0", manifestSha256: sha, id: r.id });
		expect(readFileSync(join(updates, UPDATE_FILES.urlHint), "utf8")).toBe(
			`${URL_TEMPLATE}\nstable\n`,
		);
		expect((await second.caller.updates.status()).progress?.state).toBe("queued");
		expect(await code(call(await h.addUser(orgId, "owner", "owner4")))).toBe("CONFLICT");
	});

	it("reads the host updater's status file and records the outcome in the history", async () => {
		const updates = h.deps.config.updates.dir;
		const requestId = JSON.parse(readFileSync(join(updates, UPDATE_FILES.request), "utf8"))
			.id as string;
		writeFileSync(
			join(updates, UPDATE_FILES.status),
			JSON.stringify({
				schema: 1,
				id: requestId,
				state: "rolled_back",
				message: "did not become healthy",
				from: VERSION,
				to: "99.0.0",
				startedAt: "2026-01-01T00:00:00Z",
				updatedAt: new Date().toISOString(),
				rollbackVersion: VERSION,
			}),
		);
		const o = await owner.caller.updates.status();
		expect(o.progress).toMatchObject({ state: "rolled_back", active: false });
		expect(o.history.some((x) => x.outcome === "rolled_back")).toBe(true);
		writeFileSync(join(updates, UPDATE_FILES.status), "{not json");
		expect((await owner.caller.updates.status()).progress?.state).not.toBe("healthy");
	});

	it("sends agent.update only to the node it was issued for, with a grant bound to that node", async () => {
		serve(VERSION);
		await (await h.addUser(orgId, "owner", `chk${Math.random()}`)).caller.updates.check();
		const nodeId = await h.addNode(orgId, "n1");
		await h.db.db
			.update(node)
			.set({ agentVersion: "0.0.1", capabilities: ["deploy", "update"] })
			.where(eq(node.id, nodeId));
		const hub = new FakeHub().setOnline(nodeId);
		installHub(hub);
		const rows = await owner.caller.updates.agents();
		expect(rows.nodes.find((n) => n.nodeId === nodeId)?.state).toBe("available");
		const res = await owner.caller.updates.updateAgent({ id: nodeId });
		expect(res.version).toBe(VERSION);
		const op = hub.callsOf("agent.update")[0]?.op;
		if (op?.kind !== "agent.update") throw new Error("no agent.update sent");
		expect(op).toMatchObject({
			version: VERSION,
			sha256: createHash("sha256").update(agentBytes).digest("hex"),
		});
		expect(await consumeAgentUpdateGrant(op.grantId, "nod_other", "artifact")).toBeNull();
		const served = await consumeAgentUpdateGrant(op.grantId, nodeId, "artifact");
		expect(readFileSync(served?.path ?? "")).toEqual(agentBytes);
		expect(await consumeAgentUpdateGrant(op.grantId, nodeId, "../../etc/passwd")).toBeNull();
		expect(existsSync(join(h.dataDir, "releases", VERSION, "release.json"))).toBe(true);
		const log = await h.db.db.select().from(auditLog).where(eq(auditLog.action, "update.agent"));
		expect(log).toHaveLength(1);
		expect(await code(owner.caller.updates.updateAgent({ id: nodeId }))).toBe("CONFLICT");
	});

	it("refuses an agent package that does not match the signed digest", async () => {
		serve(VERSION);
		site.set(`/stable/berth-agent-${VERSION}-linux-amd64.tar.gz`, "swapped bytes!");
		const id = await h.addNode(orgId, "n2");
		await h.db.db
			.update(node)
			.set({ agentVersion: "0.0.1", capabilities: ["update"] })
			.where(eq(node.id, id));
		await (await h.addUser(orgId, "owner", `chk${Math.random()}`)).caller.updates.check();
		installHub(new FakeHub().setOnline(id));
		rmSync(join(h.dataDir, "releases"), { recursive: true, force: true });
		const fresh = await h.addUser(orgId, "owner", "owner5");
		await expect(fresh.caller.updates.updateAgent({ id })).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
		});
	});
});

describe("servers follow the control plane", () => {
	let h: Harness;
	let owner: Actor;
	let orgId: string;
	let hub: FakeHub;
	let off: () => void;
	const failures: PlatformEvent[] = [];
	const started = Date.now();
	const step = (minutes = 0) => autoUpdateAgents(h.deps, hub, new Date(started + minutes * 60_000));
	const staged = () => ({ status: "staged", version: VERSION });
	const told = () => hub.callsOf("agent.update").map((c) => c.nodeId);
	const addServer = async (name: string, org = orgId) => {
		const id = await h.addNode(org, name);
		await h.db.db
			.update(node)
			.set({ agentVersion: "0.0.1", capabilities: ["deploy", "update"] })
			.where(eq(node.id, id));
		hub.setOnline(id);
		return id;
	};
	/** The server restarted into the new agent and said so. */
	const arrive = (id: string) =>
		h.db.db.update(node).set({ agentVersion: VERSION }).where(eq(node.id, id));
	const shown = async (id: string) =>
		(await owner.caller.updates.agents()).nodes.find((n) => n.nodeId === id);

	beforeAll(async () => {
		h = await createHarness({});
		writeFileSync(join(h.dataDir, "release-key.pem"), real.pem);
		(h.deps.config.updates as { keyFile: string }).keyFile = join(h.dataDir, "release-key.pem");
		mkdirSync(h.deps.config.updates.dir, { recursive: true });
		orgId = await h.createOrg("Acme");
		owner = await h.addUser(orgId, "owner");
		off = onPlatformEvent((e) => {
			if (e.kind === "update.agent_failed") failures.push(e);
		});
		stubReleaseHost();
		serve(VERSION);
		await owner.caller.updates.saveSettings({ manifestUrl: URL_TEMPLATE });
		await owner.caller.updates.check();
	});
	beforeEach(() => {
		serve(VERSION);
		hub = new FakeHub();
		installHub(hub);
	});
	afterEach(async () => {
		// The servers of one test are not candidates in the next.
		await h.db.db.update(node).set({ revokedAt: new Date() });
		failures.length = 0;
		site = new Map();
		installHub(null);
	});
	afterAll(async () => {
		setOutboundFetch(null);
		off();
		await h.close();
	});

	it("moves its own servers one at a time, the next only after the last one reported the new version", async () => {
		const theirs = await addServer("theirs", await h.createOrg("Tenant"));
		const a = await addServer("a");
		const b = await addServer("b");
		hub.handle("agent.update", staged);
		expect(await step()).toBe("sent");
		expect(told()).toEqual([a]);
		// New work is kept away from the server until its agent is back.
		expect([...hub.held]).toEqual([a]);
		expect(await step(1)).toBe("waiting");
		expect(told()).toEqual([a]);
		await arrive(a);
		expect(await step(2)).toBe("sent");
		expect(told()).toEqual([a, b]);
		await arrive(b);
		expect(await step(3)).toBe("idle");
		expect(told()).not.toContain(theirs);
		const audits = await h.db.db.select().from(auditLog).where(eq(auditLog.action, "update.agent"));
		expect(audits.map((x) => [x.resourceId, x.actorType, x.metadata])).toEqual(
			[a, b].map((id) => [id, "system", { from: "0.0.1", to: VERSION, automatic: true }]),
		);
	});

	it("leaves a server alone while a deployment, a database import or a command runs on it", async () => {
		const a = await addServer("busy");
		hub.handle("agent.update", staged);
		setDeployEngine(new RecordingEngine(h.db.db));
		const project = await owner.caller.project.create({ name: "Shop" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const db = await owner.caller.database.create({
			environmentId: env.id,
			nodeId: a,
			engine: "postgres",
			name: "shop-db",
		});
		const deploymentIs = (status: string) =>
			h.db.db.update(deployment).set({ status }).where(eq(deployment.serviceId, db.id));

		await deploymentIs("deploying");
		expect(await step()).toBe("idle");
		// The button is refused for the same reason, in words.
		await expect(owner.caller.updates.updateAgent({ id: a })).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("a deployment is running on it"),
		});
		await deploymentIs("succeeded");

		const importId = newId("dbi");
		await h.db.db.insert(databaseImport).values({
			id: importId,
			organizationId: orgId,
			serviceId: db.id,
			sourceEngine: "postgres",
			sourceDump: { filename: null, format: "sql", sizeBytes: 1, sha256: "0".repeat(64) },
			options: { wipe: true, safetyBackup: false, timeoutSec: 3600, tls: "default" },
		});
		expect(await step()).toBe("idle");
		await h.db.db
			.update(databaseImport)
			.set({ status: "succeeded" })
			.where(eq(databaseImport.id, importId));

		hub.setWorking(a, 1);
		expect(await step()).toBe("idle");
		expect(told()).toEqual([]);
		expect(hub.held.size).toBe(0);

		hub.setWorking(a, 0);
		expect(await step()).toBe("sent");
		expect(told()).toEqual([a]);
	});

	it("stops when a server does not come back on the new version, says so once, and goes on after it was fixed", async () => {
		const a = await addServer("a");
		const b = await addServer("b");
		hub.handle("agent.update", staged);
		expect(await step()).toBe("sent");
		// Past the time a swap takes, the server still reports the old agent: it put the old one back.
		expect(await step(11)).toBe("stopped");
		expect(await step(12)).toBe("stopped");
		expect(told()).toEqual([a]);
		expect(failures).toHaveLength(1);
		expect(failures[0]).toMatchObject({
			organizationId: orgId,
			nodeId: a,
			version: VERSION,
			agentVersion: "0.0.1",
			reason: expect.stringContaining("kept the old one"),
		});
		await arrive(a);
		expect(await step(13)).toBe("sent");
		expect(told()).toEqual([a, b]);
	});

	it("records why a server refused the update, and does not count a server that went away as a failure", async () => {
		const a = await addServer("a");
		hub.handle("agent.update", () => {
			throw new AppError("AGENT_OFFLINE", "The node disconnected.");
		});
		expect(await step()).toBe("idle");
		expect((await shown(a))?.state).toBe("available");

		hub.handle("agent.update", () => {
			throw new AppError("POLICY_VIOLATION", "The release is not signed by a pinned key.");
		});
		expect(await step(1)).toBe("stopped");
		// Announced on the next step, with the server still on the old agent.
		expect(failures).toHaveLength(0);
		expect(await step(2)).toBe("stopped");
		expect(await step(3)).toBe("stopped");
		expect(failures).toMatchObject([
			{ nodeId: a, reason: "The release is not signed by a pinned key." },
		]);
		expect(await shown(a)).toMatchObject({
			state: "failed",
			reason: "The release is not signed by a pinned key.",
		});
		// Nothing restarts, so work is not kept away from the server.
		expect(hub.held.size).toBe(0);

		// The owner can still press the button.
		hub.handle("agent.update", staged);
		await owner.caller.updates.updateAgent({ id: a });
		expect((await shown(a))?.state).toBe("updating");
	});

	it("does not call it a failure when the answer to the command was lost and the server took the update", async () => {
		const a = await addServer("a");
		const b = await addServer("b");
		const lost = () => {
			throw new AppError("AGENT_TIMEOUT", "The node did not answer agent.update within 720s.");
		};
		hub.handle("agent.update", lost);
		expect(await step()).toBe("stopped");
		await arrive(a);
		// The first server is on the new agent after all: the next one gets its turn, and nobody is alarmed.
		expect(await step(1)).toBe("stopped");
		expect(told()).toEqual([a, b]);
		expect(failures).toHaveLength(0);
		// The second one really is still on the old agent.
		expect(await step(2)).toBe("stopped");
		expect(told()).toEqual([a, b]);
		expect(failures).toMatchObject([
			{ nodeId: b, reason: "The node did not answer agent.update within 720s." },
		]);
	});

	it("does nothing when it is switched off, while the control plane is being updated, or for a release the control plane does not run yet", async () => {
		await addServer("a");
		hub.handle("agent.update", staged);
		await owner.caller.updates.saveSettings({ autoAgents: false });
		expect(await step()).toBe("off");
		await owner.caller.updates.saveSettings({ autoAgents: true });

		const status = join(h.deps.config.updates.dir, UPDATE_FILES.status);
		const now = new Date(started).toISOString();
		writeFileSync(
			status,
			JSON.stringify({
				schema: 1,
				id: "upd_12345678",
				state: "migrating",
				message: "Migrating the database",
				from: "0.0.1",
				to: VERSION,
				startedAt: now,
				updatedAt: now,
				rollbackVersion: null,
			}),
		);
		expect(await step()).toBe("waiting");
		rmSync(status);

		// A newer release is known, but the control plane does not run it: agents never move ahead.
		serve("99.0.0");
		await (await h.addUser(orgId, "owner", "second")).caller.updates.check();
		expect(await step()).toBe("idle");
		expect(told()).toEqual([]);
	});
});
