import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { type AgentHub, AppError } from "@wcws/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type Actor, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { FakeHub } from "../gateway/testing";
import { attachTerminal, TERMINAL_ROUTES, type TerminalServer } from "./http";
import { MAX_INPUT_FRAME_BYTES, type ServerFrame } from "./protocol";
import type { TerminalClock } from "./session";

const ORIGIN = "http://localhost:4100";
const MIN = 60_000;

/** Time moves only when a test says so. */
class ManualClock implements TerminalClock {
	private now = 0;
	private readonly timers = new Map<number, { at: number; fn: () => void }>();
	private nextId = 0;

	setTimeout(fn: () => void, ms: number): () => void {
		const id = this.nextId++;
		this.timers.set(id, { at: this.now + ms, fn });
		return () => this.timers.delete(id);
	}

	advance(ms: number): void {
		const target = this.now + ms;
		for (;;) {
			const due = [...this.timers.entries()]
				.filter(([, t]) => t.at <= target)
				.sort(([, a], [, b]) => a.at - b.at)[0];
			if (!due) break;
			this.timers.delete(due[0]);
			this.now = due[1].at;
			due[1].fn();
		}
		this.now = target;
	}
}

type Client = {
	ws: WebSocket;
	frames: ServerFrame[];
	closed: Promise<{ code: number; reason: string }>;
	waitFor(predicate: (f: ServerFrame) => boolean): Promise<ServerFrame>;
	send(frame: unknown): void;
};

const until = async (check: () => boolean, what: string, ms = 3000): Promise<void> => {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
};

describe("terminal websocket", () => {
	let h: Harness;
	let server: Server;
	let terminals: TerminalServer;
	let base: string;
	let owner: Actor;
	let developer: Actor;
	let outsider: Actor;
	let serviceId: string;
	let nodeId: string;
	let offlineServiceId: string;
	const fake = new FakeHub();
	const clock = new ManualClock();
	const failShells = new Set<string>();
	const hub: AgentHub = {
		isOnline: (n) => fake.isOnline(n),
		call: (n, op, o) => fake.call(n, op, o),
		onWorkloadStatus: (l) => fake.onWorkloadStatus(l),
		openStream: (n, op, handlers) =>
			op.kind === "stream.exec" && failShells.has(op.command[0] ?? "")
				? Promise.reject(new AppError("RUNTIME_ERROR", "exec failed"))
				: fake.openStream(n, op, handlers),
	};

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Terminals");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner", "outsider");
		nodeId = await h.addNode(orgId);
		const offlineNode = await h.addNode(orgId, "offline");
		fake.setOnline(nodeId);
		const project = await owner.caller.project.create({ name: "Storefront" });
		const env = await owner.caller.environment.create({
			projectId: project.id,
			name: "Production",
		});
		serviceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "web",
				spec: sampleSpec(nodeId),
			})
		).id;
		offlineServiceId = (
			await owner.caller.service.create({
				environmentId: env.id,
				name: "idle",
				spec: sampleSpec(offlineNode),
			})
		).id;
		server = createServer(getRequestListener(h.app.fetch));
		terminals = attachTerminal(server, h.deps, { hub: () => hub, clock, limits: { probeMs: 0 } });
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

	const headersOf = (actor: Actor, extra: Record<string, string> = {}) => ({
		cookie: actor.cookie,
		origin: ORIGIN,
		...extra,
	});

	/** The HTTP status a refused upgrade answers with. */
	const refusal = (
		id: string,
		headers: Record<string, string>,
		query = "",
	): Promise<{ status: number; body: string }> =>
		new Promise((resolve, reject) => {
			const ws = new WebSocket(`${base}/ws/terminal/${id}${query}`, { headers });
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

	const connect = (actor: Actor, query = "?cols=100&rows=30", id = serviceId): Promise<Client> =>
		new Promise((resolve, reject) => {
			const ws = new WebSocket(`${base}/ws/terminal/${id}${query}`, { headers: headersOf(actor) });
			const frames: ServerFrame[] = [];
			const listeners = new Set<() => void>();
			ws.on("message", (raw) => {
				frames.push(JSON.parse(String(raw)) as ServerFrame);
				for (const l of listeners) l();
			});
			const closed = new Promise<{ code: number; reason: string }>((res) =>
				ws.on("close", (code, reason) => res({ code, reason: String(reason) })),
			);
			ws.on("error", reject);
			ws.on("open", () =>
				resolve({
					ws,
					frames,
					closed,
					send: (frame) => ws.send(typeof frame === "string" ? frame : JSON.stringify(frame)),
					waitFor: (predicate) =>
						new Promise<ServerFrame>((res, rej) => {
							const timer = setTimeout(() => rej(new Error("timed out waiting for a frame")), 3000);
							const check = () => {
								const hit = frames.find(predicate);
								if (!hit) return;
								clearTimeout(timer);
								listeners.delete(check);
								res(hit);
							};
							listeners.add(check);
							check();
						}),
				}),
			);
		});

	const ready = async (actor: Actor = owner, query?: string): Promise<Client> => {
		const client = await connect(actor, query);
		await client.waitFor((f) => f.type === "ready");
		return client;
	};
	const lastStream = () => {
		const s = fake.streams.at(-1);
		if (!s) throw new Error("no stream was opened");
		return s;
	};

	describe("refusals", () => {
		it("answers 401 without a session", async () => {
			expect((await refusal(serviceId, { origin: ORIGIN })).status).toBe(401);
		});

		it("answers 401 for a garbage cookie and for a bad API key", async () => {
			expect(
				(await refusal(serviceId, { origin: ORIGIN, cookie: "wcws.session_token=forged.value" }))
					.status,
			).toBe(401);
			expect((await refusal(serviceId, { authorization: "Bearer wcws_nope" })).status).toBe(401);
		});

		it("answers 403 for a foreign Origin, and for cookies without any Origin", async () => {
			const foreign = await refusal(
				serviceId,
				headersOf(owner, { origin: "https://evil.example" }),
			);
			expect(foreign.status).toBe(403);
			expect(foreign.body).toContain("Cross-origin");
			expect((await refusal(serviceId, { cookie: owner.cookie })).status).toBe(403);
			expect(
				(await refusal(serviceId, headersOf(owner, { "sec-fetch-site": "cross-site" }))).status,
			).toBe(403);
			expect(fake.streams).toHaveLength(0);
		});

		it("answers 403 when the role lacks terminal:exec", async () => {
			const denied = await refusal(serviceId, headersOf(developer));
			expect(denied.status).toBe(403);
			expect(denied.body).toContain("permission");
			const admin = await h.addUser(owner.orgId, "admin", "adm");
			expect((await refusal(serviceId, headersOf(admin))).status).toBe(403);
		});

		it("answers 404 for a service of another organization and for unknown ids", async () => {
			expect((await refusal(serviceId, headersOf(outsider))).status).toBe(404);
			expect((await refusal("svc_unknown", headersOf(owner))).status).toBe(404);
			expect((await refusal(serviceId, headersOf(outsider))).body).toBe(
				(await refusal("svc_unknown", headersOf(outsider))).body,
			);
		});

		it("answers 400 for a bad size, 503 for an offline node and 404 for other paths", async () => {
			expect((await refusal(serviceId, headersOf(owner), "?cols=3")).status).toBe(400);
			expect((await refusal(offlineServiceId, headersOf(owner))).status).toBe(503);
			const other = await new Promise<number>((resolve) => {
				const ws = new WebSocket(`${base}/ws/elsewhere`, { headers: headersOf(owner) });
				ws.on("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0));
				ws.on("error", () => undefined);
			});
			expect(other).toBe(404);
			expect(fake.streams).toHaveLength(0);
		});

		it("is mounted in the app: a plain GET gets 426 JSON instead of the SPA", async () => {
			const mounted = h.app.routes.map((r) => `${r.method} ${r.path}`);
			for (const route of TERMINAL_ROUTES)
				expect(mounted).toContain(`${route.method} ${route.path}`);
			const res = await h.app.request("/ws/terminal/svc_x");
			expect(res.status).toBe(426);
			expect(res.headers.get("content-type")).toContain("application/json");
		});
	});

	describe("bridge", () => {
		it("opens a shell with the requested size, audits it and relays both directions", async () => {
			const client = await ready(owner, "?cols=100&rows=30");
			const ready0 = client.frames.find((f) => f.type === "ready");
			expect(ready0).toMatchObject({
				type: "ready",
				shell: "/bin/sh",
				cols: 100,
				rows: 30,
				idleTimeoutSec: 900,
				maxSessionSec: 3600,
			});
			const stream = lastStream();
			expect(stream.nodeId).toBe(nodeId);
			expect(stream.op).toMatchObject({
				kind: "stream.exec",
				command: ["/bin/sh"],
				cols: 100,
				rows: 30,
				ref: { workloadId: serviceId, name: "web" },
			});

			stream.push("stdout", "/ # ");
			await client.waitFor((f) => f.type === "output" && f.data === "/ # ");
			client.send({ type: "input", data: "ls\n" });
			client.send({ type: "resize", cols: 140, rows: 40 });
			await until(() => stream.input.length === 1 && stream.resizes.length === 1, "relay");
			expect(stream.input).toEqual(["ls\n"]);
			expect(stream.resizes).toEqual([[140, 40]]);
			client.send({ type: "ping" });
			await client.waitFor((f) => f.type === "pong");

			const audits = (await owner.caller.audit.list({ action: "terminal.open" })).items;
			expect(audits.find((e) => e.resourceId === serviceId)).toMatchObject({
				action: "terminal.open",
				resourceType: "service",
				resourceName: "web",
				actorId: owner.userId,
				actorLabel: owner.email,
			});

			client.ws.close();
			await client.closed;
			await until(() => stream.closed, "stream close");
		});

		it("tells the browser when the shell exits and closes the socket", async () => {
			const client = await ready();
			lastStream().end("exited");
			const exit = await client.waitFor((f) => f.type === "exit");
			expect(exit).toMatchObject({ type: "exit", reason: "shell_exit" });
			expect((await client.closed).code).toBe(1000);
		});

		it("reports a lost node connection distinctly", async () => {
			const client = await ready();
			lastStream().end("connection lost");
			expect(await client.waitFor((f) => f.type === "exit")).toMatchObject({ reason: "node_lost" });
			await client.closed;
		});

		it("falls back to /bin/bash when /bin/sh cannot start, and reports a shell-less container", async () => {
			failShells.add("/bin/sh");
			const client = await ready();
			expect(client.frames.find((f) => f.type === "ready")).toMatchObject({ shell: "/bin/bash" });
			expect(lastStream().op).toMatchObject({ command: ["/bin/bash"] });
			client.ws.close();
			await client.closed;

			failShells.add("/bin/bash");
			const none = await connect(owner);
			const error = await none.waitFor((f) => f.type === "error");
			expect(error).toMatchObject({ message: expect.stringContaining("no shell") });
			expect((await none.closed).code).toBe(1011);
			failShells.clear();
		});

		it("queues frames that arrive before the shell is open", async () => {
			const client = await connect(owner);
			client.send({ type: "input", data: "early\n" });
			await client.waitFor((f) => f.type === "ready");
			const stream = lastStream();
			await until(() => stream.input.length === 1, "queued input");
			expect(stream.input).toEqual(["early\n"]);
			client.ws.close();
			await client.closed;
		});

		it("closes the socket on protocol violations: oversized, binary, malformed, bad size", async () => {
			const big = await ready();
			big.ws.send(JSON.stringify({ type: "input", data: "x".repeat(MAX_INPUT_FRAME_BYTES + 1) }));
			expect((await big.closed).code).toBe(1009);
			await until(() => lastStream().closed, "stream closed after oversize");

			const binary = await ready();
			binary.ws.send(Buffer.from([1, 2, 3]));
			expect((await binary.closed).code).toBe(1003);

			const junk = await ready();
			junk.send("not json");
			expect((await junk.closed).code).toBe(1008);

			const badSize = await ready();
			badSize.send({ type: "resize", cols: 5000, rows: 2 });
			expect((await badSize.closed).code).toBe(1008);

			const unknown = await ready();
			unknown.send({ type: "exec", cmd: "rm -rf /" });
			expect((await unknown.closed).code).toBe(1008);
			// the client sees the socket close before the server has released the stream of the last one
			await until(() => fake.streams.every((s) => s.closed), "every stream closed");
		});
	});

	describe("limits", () => {
		it("allows 3 terminals per user and frees a slot when one closes", async () => {
			const open = [await ready(), await ready(), await ready()];
			const fourth = await refusal(serviceId, headersOf(owner));
			expect(fourth.status).toBe(429);
			expect(fourth.body).toContain("At most 3");
			expect(terminals.activeCount()).toBe(3);

			open[0]?.ws.close();
			await open[0]?.closed;
			await until(() => terminals.activeCount() === 2, "slot release");
			const again = await ready();
			open.push(again);
			for (const c of open) c.ws.close();
			await Promise.all(open.map((c) => c.closed));
			await until(() => terminals.activeCount() === 0, "all released");
		});

		it("counts per user: another user is not held back by the owner's terminals", async () => {
			const second = await h.addUser(owner.orgId, "owner", "second-owner");
			const mine = [await ready(), await ready(), await ready()];
			const theirs = await ready(second);
			for (const c of [...mine, theirs]) c.ws.close();
			await Promise.all([...mine, theirs].map((c) => c.closed));
		});

		it("ends an idle session after 15 minutes; input restarts the timer", async () => {
			const client = await ready();
			const stream = lastStream();
			clock.advance(14 * MIN);
			client.send({ type: "input", data: "keepalive\n" });
			await until(() => stream.input.length === 1, "input");
			clock.advance(14 * MIN);
			expect(stream.closed).toBe(false);
			client.send({ type: "ping" });
			await client.waitFor((f) => f.type === "pong");
			clock.advance(1 * MIN + 1);
			const exit = await client.waitFor((f) => f.type === "exit");
			expect(exit).toMatchObject({ reason: "idle_timeout" });
			expect((await client.closed).code).toBe(1000);
			expect(stream.closed).toBe(true);
		});

		it("ends a busy session at the 60 minute hard limit", async () => {
			const client = await ready();
			const stream = lastStream();
			for (let i = 0; i < 5; i++) {
				clock.advance(10 * MIN);
				client.send({ type: "input", data: `${i}\n` });
				await until(() => stream.input.length === i + 1, "input");
			}
			expect(stream.closed).toBe(false);
			clock.advance(10 * MIN);
			expect(await client.waitFor((f) => f.type === "exit")).toMatchObject({
				reason: "max_duration",
			});
			await client.closed;
			expect(stream.closed).toBe(true);
		});

		it("closes every terminal when the server shuts down", async () => {
			const own = createServer(getRequestListener(h.app.fetch));
			const local = attachTerminal(own, h.deps, { hub: () => hub, clock, limits: { probeMs: 0 } });
			await new Promise<void>((resolve) => own.listen(0, "127.0.0.1", resolve));
			const ws = new WebSocket(
				`ws://127.0.0.1:${(own.address() as AddressInfo).port}/ws/terminal/${serviceId}`,
				{ headers: headersOf(owner) },
			);
			const frames: ServerFrame[] = [];
			ws.on("message", (raw) => frames.push(JSON.parse(String(raw)) as ServerFrame));
			const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
			await until(() => frames.some((f) => f.type === "ready"), "ready");
			local.close();
			expect(await closed).toBe(1001);
			expect(frames.find((f) => f.type === "exit")).toMatchObject({ reason: "server_shutdown" });
			expect(local.activeCount()).toBe(0);
			own.close();
		});
	});

	describe("shell probing", () => {
		const OCI =
			'OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/sh": stat /bin/sh: no such file or directory';
		let probeServer: Server;
		let probeTerminals: TerminalServer;
		let probeBase: string;
		const probeClock = new ManualClock();

		beforeAll(async () => {
			probeServer = createServer(getRequestListener(h.app.fetch));
			probeTerminals = attachTerminal(probeServer, h.deps, {
				hub: () => fake,
				clock: probeClock,
				limits: { probeMs: 1500 },
			});
			await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
			probeBase = `ws://127.0.0.1:${(probeServer.address() as AddressInfo).port}`;
		});
		afterAll(async () => {
			probeTerminals.close();
			await new Promise<void>((resolve) => {
				probeServer.close(() => resolve());
				probeServer.closeAllConnections();
			});
		});

		const open = (frames: ServerFrame[]) => {
			const ws = new WebSocket(`${probeBase}/ws/terminal/${serviceId}`, {
				headers: headersOf(owner),
			});
			ws.on("message", (raw) => frames.push(JSON.parse(String(raw)) as ServerFrame));
			const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
			return { ws, closed };
		};

		it("moves on to /bin/bash when /bin/sh ends with a not-found message, and shows bash output after ready", async () => {
			const frames: ServerFrame[] = [];
			const before = fake.streams.length;
			const { ws, closed } = open(frames);
			await until(() => fake.streams.length === before + 1, "first shell");
			const sh = lastStream();
			expect(sh.op).toMatchObject({ command: ["/bin/sh"] });
			sh.push("stdout", OCI);
			sh.end("exited");
			await until(() => fake.streams.length === before + 2, "second shell");
			expect(sh.closed).toBe(true);
			const bash = lastStream();
			expect(bash.op).toMatchObject({ command: ["/bin/bash"] });
			bash.push("stdout", "bash-5.2# ");
			await until(() => frames.some((f) => f.type === "ready"), "ready");
			await until(() => frames.some((f) => f.type === "output"), "output");
			expect(frames.map((f) => f.type)).toEqual(["ready", "output"]);
			expect(frames[0]).toMatchObject({ shell: "/bin/bash" });
			expect(frames.some((f) => f.type === "output" && f.data.includes("OCI"))).toBe(false);
			ws.close();
			await closed;
		});

		it("reports a container with neither shell instead of showing the runtime error as a terminal", async () => {
			const frames: ServerFrame[] = [];
			const before = fake.streams.length;
			const { closed } = open(frames);
			await until(() => fake.streams.length === before + 1, "first shell");
			fake.streams[before]?.push("stdout", OCI);
			fake.streams[before]?.end("exited");
			await until(() => fake.streams.length === before + 2, "second shell");
			fake.streams[before + 1]?.push("stdout", OCI.replace("/bin/sh", "/bin/bash"));
			fake.streams[before + 1]?.end("exited");
			await until(() => frames.some((f) => f.type === "error"), "error frame");
			expect(frames.find((f) => f.type === "error")).toMatchObject({
				message: expect.stringContaining("no shell"),
			});
			expect(frames.some((f) => f.type === "ready" || f.type === "output")).toBe(false);
			expect(await closed).toBe(1011);
		});

		it("accepts a shell that stays silent once the probe window has passed", async () => {
			const frames: ServerFrame[] = [];
			const before = fake.streams.length;
			const { ws, closed } = open(frames);
			await until(() => fake.streams.length === before + 1, "shell");
			await new Promise((r) => setTimeout(r, 50));
			probeClock.advance(1500);
			await until(() => frames.some((f) => f.type === "ready"), "ready");
			expect(frames[0]).toMatchObject({ shell: "/bin/sh" });
			ws.close();
			await closed;
		});

		it("keeps a shell that exits normally right away (exit output is replayed, not mistaken for a missing shell)", async () => {
			const frames: ServerFrame[] = [];
			const before = fake.streams.length;
			const { closed } = open(frames);
			await until(() => fake.streams.length === before + 1, "shell");
			fake.streams[before]?.push("stdout", "logout\r\n");
			fake.streams[before]?.end("exited");
			await closed;
			expect(frames.map((f) => f.type)).toEqual(["ready", "output", "exit"]);
			expect(fake.streams).toHaveLength(before + 1);
		});
	});

	describe("API keys", () => {
		it("authenticates with a bearer key that carries terminal:exec, refuses one without", async () => {
			const withPerm = await owner.caller.me.apiKeys.create({
				name: "ops",
				permissions: ["terminal:exec", "service:read"],
			});
			const client = await new Promise<WebSocket>((resolve, reject) => {
				const ws = new WebSocket(`${base}/ws/terminal/${serviceId}`, {
					headers: { authorization: `Bearer ${withPerm.key}` },
				});
				ws.on("open", () => resolve(ws));
				ws.on("error", reject);
			});
			client.close();
			const without = await owner.caller.me.apiKeys.create({
				name: "reader",
				permissions: ["service:read"],
			});
			expect((await refusal(serviceId, { authorization: `Bearer ${without.key}` })).status).toBe(
				403,
			);
		});
	});
});
