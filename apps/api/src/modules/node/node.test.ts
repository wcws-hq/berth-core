import { sha256Hex } from "@wcws/crypto";
import { auditLog, enrollToken, node, service } from "@wcws/db";
import { AppError, newId } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseJoin } from "../../../test/agent-client";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { installHub } from "../gateway/hub";
import { FakeHub } from "../gateway/testing";
import { OrgPolicySchema, saveOrgPolicy } from "../settings/service";
import { touchLastSeen } from "./service";

describe("node module", () => {
	let h: Harness;
	let orgId: string;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let stranger: Actor;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Nodes");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		stranger = await h.addUser(await h.createOrg("Strangers"), "owner");
	});
	afterEach(() => installHub(null));
	afterAll(async () => {
		await h.close();
	});

	describe("join tokens", () => {
		it("returns the token once, stores only a hash and keeps the secret out of audit and reads", async () => {
			const res = await owner.caller.node.createEnrollToken({ name: "edge-1", runtime: "docker" });
			expect(res.token.startsWith("wcws_join_v1.")).toBe(true);
			const join = parseJoin(res.token);
			expect(join.enrollUrl).toBe("https://127.0.0.1:4443/agent/enroll");
			expect(join.caSha256).toMatch(/^[a-f0-9]{64}$/);
			const ttl = new Date(res.expiresAt).getTime() - Date.now();
			expect(ttl).toBeGreaterThan(14 * 60_000);
			expect(ttl).toBeLessThanOrEqual(15 * 60_000);

			const [row] = await h.deps.db.select().from(enrollToken).where(eq(enrollToken.id, res.id));
			expect(row?.tokenHash).toBe(sha256Hex(join.secret));
			expect(JSON.stringify(row)).not.toContain(join.secret);
			expect(row).toMatchObject({
				organizationId: orgId,
				runtime: "docker",
				name: "edge-1",
				usedAt: null,
			});

			const audit = await h.deps.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "node.enroll_token"), eq(auditLog.resourceId, res.id)));
			expect(audit).toHaveLength(1);
			expect(audit[0]).toMatchObject({
				actorType: "user",
				actorId: owner.userId,
				organizationId: orgId,
			});
			expect(JSON.stringify(audit[0])).not.toContain(join.secret);

			const everything = JSON.stringify([
				await owner.caller.node.list({}),
				await admin.caller.node.list({}),
			]);
			expect(everything).not.toContain(join.secret);
			expect(everything).not.toContain("wcws_join_v1");
		});

		it("issues a different secret every time and validates the input", async () => {
			const a = parseJoin(
				(await owner.caller.node.createEnrollToken({ name: "a", runtime: "kubernetes" })).token,
			);
			const b = parseJoin(
				(await owner.caller.node.createEnrollToken({ name: "a", runtime: "kubernetes" })).token,
			);
			expect(a.secret).not.toBe(b.secret);
			expect(a.caSha256).toBe(b.caSha256);
			expect(
				await codeOf(() => owner.caller.node.createEnrollToken({ name: "", runtime: "docker" })),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.node.createEnrollToken({ name: "x", runtime: "podman" as "docker" }),
				),
			).toBe("BAD_REQUEST");
		});
	});

	describe("permissions", () => {
		it("lets viewers and developers read but not change nodes; admins and owners can", async () => {
			const id = await h.addNode(orgId, "perm");
			const writes = (a: Actor) => [
				() => a.caller.node.createEnrollToken({ name: "p", runtime: "docker" }),
				() => a.caller.node.rename({ id, name: `renamed-${newId("x").slice(-6)}` }),
				() => a.caller.node.prepare({ id }),
				() => a.caller.node.revoke({ id: "nod_missing" }),
				() => a.caller.node.delete({ id: "nod_missing" }),
			];
			for (const a of [viewer, developer]) {
				expect((await a.caller.node.list({})).items.length).toBeGreaterThan(0);
				expect((await a.caller.node.get({ id })).id).toBe(id);
				for (const w of writes(a)) expect(await codeOf(w)).toBe("FORBIDDEN");
			}
			expect(
				await codeOf(() =>
					admin.caller.node.createEnrollToken({ name: "by-admin", runtime: "docker" }),
				),
			).toBe("OK");
			expect(await codeOf(() => admin.caller.node.rename({ id, name: "by-admin-name" }))).toBe(
				"OK",
			);
			expect(await codeOf(() => admin.caller.node.delete({ id: "nod_missing" }))).toBe("NOT_FOUND");
		});
	});

	describe("organization isolation", () => {
		it("hides other organizations' nodes from every procedure", async () => {
			const id = await h.addNode(orgId, "private");
			installHub(new FakeHub().setOnline(id));
			expect((await stranger.caller.node.list({})).items.map((n) => n.id)).not.toContain(id);
			const calls = [
				() => stranger.caller.node.get({ id }),
				() => stranger.caller.node.rename({ id, name: "mine" }),
				() => stranger.caller.node.revoke({ id }),
				() => stranger.caller.node.delete({ id }),
				() => stranger.caller.node.prepare({ id }),
				() => stranger.caller.node.inspect({ id }),
			];
			for (const c of calls) expect(await codeOf(c)).toBe("NOT_FOUND");
			const [row] = await h.deps.db.select().from(node).where(eq(node.id, id));
			expect(row).toMatchObject({ revokedAt: null });
			expect(await h.deps.db.select().from(node).where(eq(node.id, id))).toHaveLength(1);
		});
	});

	describe("status, listing and lifecycle", () => {
		it("derives status from the hub and the stored state", async () => {
			const online = await h.addNode(orgId, "live");
			const gone = await h.addNode(orgId, "gone");
			const pendingId = newId("nod");
			await h.deps.db.insert(node).values({
				id: pendingId,
				organizationId: orgId,
				name: `fresh-${pendingId.slice(-4)}`,
				status: "pending",
			});
			installHub(new FakeHub().setOnline(online));
			expect((await owner.caller.node.get({ id: online })).status).toBe("online");
			expect((await owner.caller.node.get({ id: gone })).status).toBe("offline");
			expect((await owner.caller.node.get({ id: pendingId })).status).toBe("pending");
			installHub(null);
			expect((await owner.caller.node.get({ id: online })).status).toBe("offline");
		});

		it("paginates newest first with an opaque cursor", async () => {
			const solo = await h.createOrg("Pagination");
			const o = await h.addUser(solo, "owner");
			const ids = [
				await h.addNode(solo, "a"),
				await h.addNode(solo, "b"),
				await h.addNode(solo, "c"),
			];
			const first = await o.caller.node.list({ limit: 2 });
			expect(first.items).toHaveLength(2);
			expect(first.nextCursor).not.toBeNull();
			const second = await o.caller.node.list({ limit: 2, cursor: first.nextCursor ?? "" });
			expect(second.items).toHaveLength(1);
			expect(second.nextCursor).toBeNull();
			expect([...first.items, ...second.items].map((n) => n.id).sort()).toEqual([...ids].sort());
			expect(await codeOf(() => o.caller.node.list({ limit: 201 }))).toBe("BAD_REQUEST");
			expect(await codeOf(() => o.caller.node.list({ cursor: "garbage" }))).toBe("BAD_REQUEST");
		});

		it("renames with an audit entry and refuses duplicate names", async () => {
			const a = await h.addNode(orgId, "rename-a");
			const b = await h.addNode(orgId, "rename-b");
			const renamed = await owner.caller.node.rename({ id: a, name: "primary-eu" });
			expect(renamed.name).toBe("primary-eu");
			expect(await codeOf(() => owner.caller.node.rename({ id: b, name: "primary-eu" }))).toBe(
				"CONFLICT",
			);
			const audit = await h.deps.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "node.update"), eq(auditLog.resourceId, a)));
			expect(audit).toHaveLength(1);
		});

		it("revokes (closing the live socket, idempotently) and audits it", async () => {
			const id = await h.addNode(orgId, "to-revoke");
			const hub = new FakeHub().setOnline(id);
			installHub(hub);
			const dto = await owner.caller.node.revoke({ id });
			expect(dto).toMatchObject({ status: "revoked" });
			expect(dto.revokedAt).not.toBeNull();
			expect(hub.isOnline(id)).toBe(false);
			await owner.caller.node.revoke({ id });
			const audit = await h.deps.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "node.revoke"), eq(auditLog.resourceId, id)));
			expect(audit).toHaveLength(1);
		});

		it("refuses to delete a node that still has services and deletes it once they are gone", async () => {
			const id = await h.addNode(orgId, "busy");
			const project = await owner.caller.project.create({ name: "Billing" });
			const env = await owner.caller.environment.create({ projectId: project.id, name: "Staging" });
			const svc = await owner.caller.service.create({
				environmentId: env.id,
				name: "worker",
				spec: sampleSpec(id),
			});
			expect((await owner.caller.node.get({ id })).serviceCount).toBe(1);
			await expect(owner.caller.node.delete({ id })).rejects.toMatchObject({
				code: "CONFLICT",
				message: "1 app or database still runs on this server. Remove or move it first.",
			});
			expect(await h.deps.db.select().from(node).where(eq(node.id, id))).toHaveLength(1);

			await h.deps.db.delete(service).where(eq(service.id, svc.id));
			await owner.caller.node.delete({ id });
			expect(await h.deps.db.select().from(node).where(eq(node.id, id))).toHaveLength(0);
			const audit = await h.deps.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "node.delete"), eq(auditLog.resourceId, id)));
			expect(audit).toHaveLength(1);
		});

		it("refuses to delete a server that runs several apps and says how many", async () => {
			const id = await h.addNode(orgId, "busier");
			const project = await owner.caller.project.create({ name: "Platform" });
			const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
			for (const name of ["api", "web"]) {
				await owner.caller.service.create({
					environmentId: env.id,
					name,
					spec: sampleSpec(id),
				});
			}
			await expect(owner.caller.node.delete({ id })).rejects.toMatchObject({
				code: "CONFLICT",
				message: "2 apps and databases still run on this server. Remove or move them first.",
			});
			expect(await h.deps.db.select().from(node).where(eq(node.id, id))).toHaveLength(1);
		});

		it("still revokes a server that runs apps: the services stay, only the connection is cut", async () => {
			const id = await h.addNode(orgId, "revoked-busy");
			const project = await owner.caller.project.create({ name: "Revocation" });
			const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
			await owner.caller.service.create({
				environmentId: env.id,
				name: "keeps-running",
				spec: sampleSpec(id),
			});
			const hub = new FakeHub().setOnline(id);
			installHub(hub);
			const dto = await owner.caller.node.revoke({ id });
			expect(dto).toMatchObject({ status: "revoked", serviceCount: 1 });
			expect(hub.isOnline(id)).toBe(false);
			expect((await owner.caller.node.get({ id })).serviceCount).toBe(1);
		});
	});

	describe("last seen", () => {
		it("is written by heartbeats, but at most once per half minute", async () => {
			const id = await h.addNode(orgId, "heartbeat");
			const t0 = new Date("2026-11-16T10:00:00Z");
			await touchLastSeen(h.deps.db, id, t0);
			const read = async () =>
				(await h.deps.db.select({ at: node.lastSeenAt }).from(node).where(eq(node.id, id)))[0]?.at;
			expect(await read()).toEqual(t0);
			// Ten seconds later, within the gap: not rewritten.
			await touchLastSeen(h.deps.db, id, new Date(t0.getTime() + 10_000));
			expect(await read()).toEqual(t0);
			// Thirty-one seconds later: rewritten.
			const later = new Date(t0.getTime() + 31_000);
			await touchLastSeen(h.deps.db, id, later);
			expect(await read()).toEqual(later);
		});
	});

	describe("prepare and inspect", () => {
		it("sends node.prepare with the ingress ports and the org ACME email, and remembers success", async () => {
			const id = await h.addNode(orgId, "prep-ok");
			await saveOrgPolicy(
				h.deps.db,
				orgId,
				OrgPolicySchema.parse({ acmeEmail: "ops@example.com" }),
			);
			const hub = new FakeHub().setOnline(id);
			installHub(hub);
			const state = await owner.caller.node.prepare({ id });
			expect(state).toMatchObject({ ok: true, httpPort: 8088, httpsPort: 8443 });
			expect(hub.callsOf("node.prepare")[0]?.op).toEqual({
				kind: "node.prepare",
				ingress: { httpPort: 8088, httpsPort: 8443, acmeEmail: "ops@example.com" },
			});
			const dto = await owner.caller.node.get({ id });
			expect(dto.prepare).toMatchObject({ ok: true, httpPort: 8088 });
			const audit = await h.deps.db
				.select()
				.from(auditLog)
				.where(and(eq(auditLog.action, "node.prepare"), eq(auditLog.resourceId, id)));
			expect(audit).toHaveLength(1);
		});

		it("records a failed preparation on the node and reports the agent's error", async () => {
			const id = await h.addNode(orgId, "prep-bad");
			installHub(
				new FakeHub().setOnline(id).handle("node.prepare", () => {
					throw new AppError("RUNTIME_ERROR", "cannot bind port 8088");
				}),
			);
			await expect(owner.caller.node.prepare({ id })).rejects.toMatchObject({
				code: "BAD_GATEWAY",
				message: "cannot bind port 8088",
			});
			expect((await owner.caller.node.get({ id })).prepare).toMatchObject({
				ok: false,
				error: "cannot bind port 8088",
			});
		});

		it("reports an offline node and a missing gateway as unavailable", async () => {
			const id = await h.addNode(orgId, "prep-off");
			expect(await codeOf(() => owner.caller.node.prepare({ id }))).toBe("SERVICE_UNAVAILABLE");
			installHub(new FakeHub());
			expect(await codeOf(() => owner.caller.node.prepare({ id }))).toBe("SERVICE_UNAVAILABLE");
			expect(await codeOf(() => owner.caller.node.inspect({ id }))).toBe("SERVICE_UNAVAILABLE");
		});

		it("returns the agent's node.inspect data", async () => {
			const id = await h.addNode(orgId, "inspect");
			const hub = new FakeHub()
				.setOnline(id)
				.handle("node.inspect", () => ({ runtimeVersion: "27.3.1", cpus: 8 }));
			installHub(hub);
			expect(await owner.caller.node.inspect({ id })).toEqual({
				info: { runtimeVersion: "27.3.1", cpus: 8 },
			});
		});
	});
});
