import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { registry, service } from "@wcws/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness, sampleSpec } from "../../../test/harness";
import { registryPasswordAad, resolveRegistryAuth } from "./service";

const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;

describe("registry module", () => {
	let h: Harness;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let outsider: Actor;
	let orgId: string;
	let nodeId: string;

	// A registry on loopback: mode "basic" accepts Basic on /v2/, "bearer" demands the token handshake.
	let server: Server;
	let port: number;
	let mode: "basic" | "bearer" = "basic";
	let hits = 0;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Registries");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		outsider = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		nodeId = await h.addNode(orgId);

		server = createServer((req, res) => {
			hits++;
			const ok = req.headers.authorization === basic("ci", "s3cret");
			if (req.url?.startsWith("/token")) {
				res.writeHead(ok ? 200 : 401).end(ok ? '{"token":"t"}' : "{}");
			} else if (mode === "basic") {
				res.writeHead(ok ? 200 : 401, { "www-authenticate": 'Basic realm="reg"' }).end("{}");
			} else {
				res
					.writeHead(401, {
						"www-authenticate": `Bearer realm="http://127.0.0.1:${port}/token",service="local"`,
					})
					.end("{}");
			}
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		port = (server.address() as AddressInfo).port;
	});
	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
		await h.close();
	});

	it("creates a registry, stores the password as a bound envelope and never returns it", async () => {
		const created = await owner.caller.registry.create({
			name: "ghcr",
			host: "ghcr.io",
			username: "bot",
			password: "hunter2-hunter2",
		});
		expect(Object.keys(created).sort()).toEqual(
			["createdAt", "host", "id", "name", "updatedAt", "username"].sort(),
		);
		const list = await owner.caller.registry.list({});
		expect(JSON.stringify(list)).not.toContain("hunter2");
		expect(list.items.map((r) => r.name)).toContain("ghcr");

		const row = (await h.db.db.select().from(registry).where(eq(registry.id, created.id)))[0];
		expect(row?.password.startsWith("wenv1.")).toBe(true);
		expect(row?.password).not.toContain("hunter2");
		const keyring = h.deps.keyring;
		expect(keyring.decrypt(row?.password ?? "", registryPasswordAad(created.id))).toBe(
			"hunter2-hunter2",
		);
		expect(() => keyring.decrypt(row?.password ?? "", registryPasswordAad("reg_other"))).toThrow();

		const audit = await owner.caller.audit.list({
			action: "registry.create",
			resourceId: created.id,
		});
		expect(audit.items).toHaveLength(1);
		expect(JSON.stringify(audit.items[0])).not.toContain("hunter2");
	});

	it("updates fields, replaces the password only when sent, and audits the changed keys", async () => {
		const reg = await owner.caller.registry.create({
			name: "hub",
			host: "docker.io",
			username: "a",
			password: "old-password",
		});
		const renamed = await owner.caller.registry.update({ id: reg.id, name: "dockerhub" });
		expect(renamed.name).toBe("dockerhub");
		expect((await resolveRegistryAuth(h.db.db, h.deps.keyring, reg.id, orgId)).password).toBe(
			"old-password",
		);
		await owner.caller.registry.update({ id: reg.id, password: "new-password", username: "b" });
		expect(await resolveRegistryAuth(h.db.db, h.deps.keyring, reg.id, orgId)).toEqual({
			server: "docker.io",
			username: "b",
			password: "new-password",
		});
		const audit = await owner.caller.audit.list({ action: "registry.update", resourceId: reg.id });
		expect(audit.items[0]?.metadata).toMatchObject({ changed: ["username", "password"] });
		expect(JSON.stringify(audit.items)).not.toContain("new-password");
	});

	it("requires the password again when the host changes", async () => {
		const reg = await owner.caller.registry.create({
			name: "moving",
			host: "moving.example.com",
			username: "u",
			password: "p-old",
		});
		expect(
			await codeOf(() => owner.caller.registry.update({ id: reg.id, host: "evil.example.net" })),
		).toBe("BAD_REQUEST");
		expect((await owner.caller.registry.list({})).items.find((r) => r.id === reg.id)?.host).toBe(
			"moving.example.com",
		);
		await owner.caller.registry.update({
			id: reg.id,
			host: "moved.example.com",
			password: "p-new",
		});
		expect((await resolveRegistryAuth(h.db.db, h.deps.keyring, reg.id, orgId)).server).toBe(
			"moved.example.com",
		);
		// Re-sending the same host is not a change.
		await owner.caller.registry.update({ id: reg.id, host: "moved.example.com" });
	});

	it("refuses an image on another registry than the credentials belong to", async () => {
		const reg = await owner.caller.registry.create({
			name: "bound",
			host: "registry.bound.example.com",
			username: "u",
			password: "p",
		});
		const project = await owner.caller.project.create({ name: "Reg binding" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const spec = (image: string) =>
			sampleSpec(nodeId, { source: { type: "image", image, registryId: reg.id } });
		const evil = spec("attacker.example.net/app:1");
		expect(
			await codeOf(() =>
				owner.caller.service.create({ environmentId: env.id, name: "evil", spec: evil }),
			),
		).toBe("UNPROCESSABLE_CONTENT");
		const pre = await owner.caller.service.preflight({ environmentId: env.id, spec: evil });
		expect(pre.violations.map((v) => v.code)).toContain("REGISTRY_HOST_MISMATCH");
		// Docker Hub images do not match a private registry either.
		expect(
			(await owner.caller.service.preflight({ environmentId: env.id, spec: spec("nginx:1.27") }))
				.ok,
		).toBe(false);
		expect(
			(
				await owner.caller.service.preflight({
					environmentId: env.id,
					spec: spec("registry.bound.example.com/app:1"),
				})
			).ok,
		).toBe(true);
	});

	it("rejects hosts with a scheme or path and duplicate names", async () => {
		const base = { username: "u", password: "p" };
		expect(
			await codeOf(() =>
				owner.caller.registry.create({ ...base, name: "x", host: "https://ghcr.io" }),
			),
		).toBe("BAD_REQUEST");
		expect(
			await codeOf(() => owner.caller.registry.create({ ...base, name: "x", host: "ghcr.io/org" })),
		).toBe("BAD_REQUEST");
		await owner.caller.registry.create({ ...base, name: "dup", host: "a.example.com" });
		expect(
			await codeOf(() =>
				owner.caller.registry.create({ ...base, name: "dup", host: "b.example.com" }),
			),
		).toBe("CONFLICT");
	});

	it("refuses to delete a registry a service still pulls from", async () => {
		const reg = await owner.caller.registry.create({
			name: "used",
			host: "registry.example.com",
			username: "u",
			password: "p",
		});
		const project = await owner.caller.project.create({ name: "Reg project" });
		const env = await owner.caller.environment.create({ projectId: project.id, name: "Prod" });
		const svc = await owner.caller.service.create({
			environmentId: env.id,
			name: "pulls",
			spec: sampleSpec(nodeId, {
				source: { type: "image", image: "registry.example.com/app:1.0", registryId: reg.id },
			}),
		});
		expect(await codeOf(() => owner.caller.registry.delete({ id: reg.id }))).toBe("CONFLICT");
		await h.db.db.delete(service).where(eq(service.id, svc.id));
		await owner.caller.registry.delete({ id: reg.id });
		expect(await codeOf(() => owner.caller.registry.update({ id: reg.id, name: "gone" }))).toBe(
			"NOT_FOUND",
		);
		const audit = await owner.caller.audit.list({ action: "registry.delete", resourceId: reg.id });
		expect(audit.items).toHaveLength(1);
	});

	it("enforces permissions per role", async () => {
		const input = { name: "perm", host: "p.example.com", username: "u", password: "p" };
		expect(await codeOf(() => viewer.caller.registry.list({}))).toBe("OK");
		expect(await codeOf(() => developer.caller.registry.list({}))).toBe("OK");
		expect(await codeOf(() => viewer.caller.registry.create(input))).toBe("FORBIDDEN");
		expect(await codeOf(() => developer.caller.registry.create(input))).toBe("FORBIDDEN");
		const reg = await admin.caller.registry.create(input);
		expect(await codeOf(() => developer.caller.registry.update({ id: reg.id, name: "n" }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => developer.caller.registry.test({ id: reg.id }))).toBe("FORBIDDEN");
		expect(await codeOf(() => viewer.caller.registry.delete({ id: reg.id }))).toBe("FORBIDDEN");
	});

	it("isolates organizations: foreign ids look missing and credentials do not resolve", async () => {
		const reg = await owner.caller.registry.create({
			name: "private-to-org",
			host: "iso.example.com",
			username: "u",
			password: "p",
		});
		expect((await outsider.caller.registry.list({})).items).toEqual([]);
		for (const call of [
			() => outsider.caller.registry.update({ id: reg.id, name: "stolen" }),
			() => outsider.caller.registry.delete({ id: reg.id }),
			() => outsider.caller.registry.test({ id: reg.id }),
		]) {
			expect(await codeOf(call)).toBe("NOT_FOUND");
		}
		await expect(
			resolveRegistryAuth(h.db.db, h.deps.keyring, reg.id, outsider.orgId),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("paginates the list newest first", async () => {
		const orgB = await h.createOrg("Many registries");
		const boss = await h.addUser(orgB, "owner");
		for (let i = 0; i < 5; i++) {
			await boss.caller.registry.create({
				name: `r${i}`,
				host: `r${i}.example.com`,
				username: "u",
				password: "p",
			});
		}
		const first = await boss.caller.registry.list({ limit: 2 });
		expect(first.items.map((r) => r.name)).toEqual(["r4", "r3"]);
		expect(first.nextCursor).not.toBeNull();
		const second = await boss.caller.registry.list({ limit: 2, cursor: first.nextCursor ?? "" });
		expect(second.items.map((r) => r.name)).toEqual(["r2", "r1"]);
	});

	describe("connection test", () => {
		const creds = () => ({ host: `127.0.0.1:${port}`, username: "ci", password: "s3cret" });

		it("refuses loopback registries unless the organization allows local registries", async () => {
			hits = 0;
			const result = await owner.caller.registry.test(creds());
			expect(result.ok).toBe(false);
			expect(result.message).toMatch(/private or internal/);
			expect(hits).toBe(0);
		});

		it("always refuses metadata and private addresses, even with local registries allowed", async () => {
			await owner.caller.settings.update({ allowLocalRegistries: true });
			for (const host of ["169.254.169.254", "10.0.0.5:5000", "192.168.1.10", "[fd00::1]:5000"]) {
				const result = await owner.caller.registry
					.test({ host, username: "u", password: "p" })
					.catch((e: unknown) => ({ ok: false, message: String(e) }));
				expect(result.ok, host).toBe(false);
			}
		});

		it("accepts valid Basic credentials on a loopback registry once allowed", async () => {
			await owner.caller.settings.update({ allowLocalRegistries: true });
			mode = "basic";
			expect(await owner.caller.registry.test(creds())).toMatchObject({ ok: true, status: 200 });
			const bad = await owner.caller.registry.test({ ...creds(), password: "wrong" });
			expect(bad).toMatchObject({ ok: false, status: 401 });
		});

		it("follows the Bearer token handshake used by hosted registries", async () => {
			await owner.caller.settings.update({ allowLocalRegistries: true });
			mode = "bearer";
			expect(await owner.caller.registry.test(creds())).toMatchObject({ ok: true });
			expect(await owner.caller.registry.test({ ...creds(), username: "nobody" })).toMatchObject({
				ok: false,
				status: 401,
			});
		});

		it("tests a stored registry by id and decrypts its password server side", async () => {
			await owner.caller.settings.update({ allowLocalRegistries: true });
			mode = "basic";
			const reg = await owner.caller.registry.create({
				name: "local-5001",
				host: `127.0.0.1:${port}`,
				username: "ci",
				password: "s3cret",
			});
			expect(await owner.caller.registry.test({ id: reg.id })).toMatchObject({ ok: true });
			await owner.caller.registry.update({ id: reg.id, password: "rotated" });
			expect(await owner.caller.registry.test({ id: reg.id })).toMatchObject({ ok: false });
		});
	});
});
