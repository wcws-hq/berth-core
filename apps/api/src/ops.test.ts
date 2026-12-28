import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, BASE_URL, createHarness, type Harness } from "../test/harness";

describe("operational limits and probes", () => {
	let h: Harness;
	let owner: Actor;
	let other: Actor;

	const openStream = async (who: Actor) =>
		(await who.caller.backup.events({}))[Symbol.asyncIterator]();

	beforeAll(async () => {
		h = await createHarness({ WCWS_MAX_STREAMS_PER_USER: "2", WCWS_MAX_STREAMS_PER_ORG: "3" });
		const orgId = await h.createOrg("Ops");
		owner = await h.addUser(orgId, "owner");
		other = await h.addUser(orgId, "owner", "second");
	});
	afterAll(async () => {
		await h.close();
	});

	describe("readiness", () => {
		it("is ready with no registered loops, and /healthz never depends on them", async () => {
			expect((await h.app.request("/readyz")).status).toBe(200);
			h.deps.readiness.require("deploy-engine", () => false);
			const down = await h.app.request("/readyz");
			expect(down.status).toBe(503);
			expect(await down.json()).toEqual({
				status: "unavailable",
				database: "ok",
				failing: ["deploy-engine"],
			});
			expect(await (await h.app.request("/healthz")).json()).toEqual({ status: "ok" });
			h.deps.readiness.require("deploy-engine", () => true);
			expect((await h.app.request("/readyz")).status).toBe(200);
		});

		it("reports a failing loop through system.health as well", async () => {
			h.deps.readiness.require("agent-gateway", () => false);
			const health = await owner.caller.system.health();
			expect(health.loops).toEqual(["agent-gateway"]);
			expect(health.ok).toBe(false);
			h.deps.readiness.require("agent-gateway", () => true);
			expect((await owner.caller.system.health()).loops).toEqual([]);
		});

		it("answers 503 draining and refuses new work once shutdown has begun", async () => {
			const fresh = await createHarness();
			try {
				fresh.deps.readiness.startDraining();
				const ready = await fresh.app.request("/readyz");
				expect(ready.status).toBe(503);
				expect(await ready.json()).toMatchObject({ status: "draining" });
				expect((await fresh.app.request("/healthz")).status).toBe(200);
				const work = await fresh.app.request("/api/trpc/setup.status");
				expect(work.status).toBe(503);
				expect(work.headers.get("connection")).toBe("close");
				expect(work.headers.get("retry-after")).toBe("5");
			} finally {
				await fresh.close();
			}
		});
	});

	describe("live stream caps", () => {
		it("allows the configured number per user, refuses the next, and frees slots when streams end", async () => {
			const open = () => openStream(owner);
			const first = await open();
			const second = await open();
			expect(h.deps.streams.open).toBe(2);
			await expect(open()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
			await first.return?.();
			const third = await open();
			await second.return?.();
			await third.return?.();
			expect(h.deps.streams.open).toBe(0);
		});

		it("counts per organization across users", async () => {
			const a = await openStream(owner);
			const b = await openStream(other);
			const c = await openStream(other);
			// Three open in the organization: the next one is refused even though `owner` holds only one.
			await expect(owner.caller.backup.events({})).rejects.toMatchObject({
				code: "TOO_MANY_REQUESTS",
			});
			for (const it of [a, b, c]) await it.return?.();
			expect(h.deps.streams.open).toBe(0);
		});
	});

	describe("request body limits per route class", () => {
		const post = (path: string, bytes: number) =>
			h.app.request(path, {
				method: "POST",
				headers: {
					origin: BASE_URL,
					"content-type": "application/json",
					"content-length": String(bytes),
				},
				body: JSON.stringify({ pad: "x".repeat(bytes) }).slice(0, bytes),
			});

		it("caps auth endpoints at 64 KiB", async () => {
			expect((await post("/api/auth/sign-in/email", 100 * 1024)).status).toBe(413);
		});

		it("caps platform routes at 16 KiB", async () => {
			expect((await post("/api/platform/backup/download", 20 * 1024)).status).toBe(413);
		});

		it("caps tRPC bodies at 4 MiB", async () => {
			expect((await post("/api/trpc/project.create", 5 * 1024 * 1024)).status).toBe(413);
		});
	});
});
