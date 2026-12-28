import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { type AgentHub, AppError } from "@wcws/shared";
import { buildDatabaseSpec } from "@wcws/templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { FakeHub } from "../gateway/testing";
import { attachTerminal, type TerminalServer } from "./http";
import type { ServerFrame } from "./protocol";

const ORIGIN = "http://localhost:4100";
const PASSWORD = "s3cret-engine-password";

describe("engine terminal", () => {
	let h: Harness;
	let server: Server;
	let terminals: TerminalServer;
	let base: string;
	let owner: Actor;
	let developer: Actor;
	let appId: string;
	let databaseId: string;
	let nodeId: string;
	const fake = new FakeHub();
	const failCommands = new Set<string>();
	const hub: AgentHub = {
		isOnline: (n) => fake.isOnline(n),
		call: (n, op, o) => fake.call(n, op, o),
		onWorkloadStatus: (l) => fake.onWorkloadStatus(l),
		openStream: (n, op, handlers) =>
			op.kind === "stream.exec" && failCommands.has(op.command[0] ?? "")
				? Promise.reject(new AppError("RUNTIME_ERROR", "exec failed"))
				: fake.openStream(n, op, handlers),
	};

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Engine terminals");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		nodeId = await h.addNode(orgId);
		fake.setOnline(nodeId);
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		appId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(nodeId),
			})
		).id;
		await owner.caller.secret.create({
			environmentId: env.id,
			name: "pgterm-password",
			value: PASSWORD,
		});
		const { spec } = buildDatabaseSpec({
			engine: "postgres",
			version: "17",
			nodeId,
			databaseName: "shop",
			username: "app",
			volumeGiB: 1,
			memoryMiB: 512,
			secretPrefix: "pgterm",
		});
		databaseId = (
			await owner.caller.service.create({ environmentId: env.id, name: "pgterm", spec })
		).id;
		server = createServer(getRequestListener(h.app.fetch));
		terminals = attachTerminal(server, h.deps, { hub: () => hub, limits: { probeMs: 0 } });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	afterAll(async () => {
		terminals.close();
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
		await h.close();
	});

	const headersOf = (actor: Actor) => ({ cookie: actor.cookie, origin: ORIGIN });

	const refusal = (
		id: string,
		actor: Actor,
		query: string,
	): Promise<{ status: number; body: string }> =>
		new Promise((resolve, reject) => {
			const ws = new WebSocket(`${base}/ws/terminal/${id}${query}`, { headers: headersOf(actor) });
			ws.on("unexpected-response", (_req, res) => {
				let body = "";
				res.on("data", (c) => {
					body += String(c);
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
			});
			ws.on("open", () => {
				ws.close();
				reject(new Error("the upgrade was accepted"));
			});
			ws.on("error", () => undefined);
		});

	/** Opens a session and resolves with the first frame of the wanted type. */
	const firstFrame = (id: string, query: string, type: ServerFrame["type"]): Promise<ServerFrame> =>
		new Promise((resolve, reject) => {
			const ws = new WebSocket(`${base}/ws/terminal/${id}${query}`, { headers: headersOf(owner) });
			const timer = setTimeout(() => reject(new Error("timed out waiting for a frame")), 3000);
			ws.on("message", (raw) => {
				const frame = JSON.parse(String(raw)) as ServerFrame;
				if (frame.type !== type) return;
				clearTimeout(timer);
				ws.close();
				resolve(frame);
			});
			ws.on("error", reject);
		});

	it("starts the engine client with variable names only and audits the mode", async () => {
		const ready = await firstFrame(databaseId, "?cols=100&rows=30&mode=engine", "ready");
		expect(ready).toMatchObject({ type: "ready", shell: "psql" });
		const op = fake.streams.at(-1)?.op;
		expect(op).toMatchObject({
			kind: "stream.exec",
			command: [
				"sh",
				"-c",
				'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
			],
			ref: { workloadId: databaseId, name: "pgterm" },
		});
		expect(JSON.stringify(op)).not.toContain(PASSWORD);
		const entry = (await owner.caller.audit.list({ action: "terminal.open" })).items.find(
			(e) => e.resourceId === databaseId,
		);
		expect(entry?.metadata).toMatchObject({ mode: "engine", engine: "psql" });
		expect(JSON.stringify(entry)).not.toContain(PASSWORD);
	});

	it("keeps the default shell for a database when no mode is asked for", async () => {
		await firstFrame(databaseId, "?cols=100&rows=30", "ready");
		expect(fake.streams.at(-1)?.op).toMatchObject({ command: ["/bin/sh"] });
	});

	it("is refused for a service that is not a database", async () => {
		const before = fake.streams.length;
		const refused = await refusal(appId, owner, "?mode=engine");
		expect(refused.status).toBe(400);
		expect(refused.body).toContain("database");
		expect(fake.streams).toHaveLength(before);
	});

	it("needs terminal:exec like a shell does", async () => {
		expect((await refusal(databaseId, developer, "?mode=engine")).status).toBe(403);
	});

	it("does not fall back to another shell when the client cannot start", async () => {
		failCommands.add("sh");
		try {
			const error = await firstFrame(databaseId, "?mode=engine", "error");
			expect(error).toMatchObject({ message: expect.stringContaining("psql") });
		} finally {
			failCommands.delete("sh");
		}
	});

	it("rejects an unknown mode", async () => {
		expect((await refusal(databaseId, owner, "?mode=root")).status).toBe(400);
	});
});
