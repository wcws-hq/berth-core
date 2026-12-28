import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { auditLog, service, upload, uploadGrant } from "@wcws/db";
import { UPLOAD_MAX_BYTES, UPLOAD_TTL_HOURS } from "@wcws/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTar, buildTarGz, buildZip } from "../../../../../packages/archive/test/builders";
import {
	type Actor,
	BASE_URL,
	codeOf,
	createHarness,
	type Harness,
	sampleSpec,
} from "../../../test/harness";
import { DEFAULT_ROUTE_LIMITS } from "../../http/rate-limit";
import { displayFilename, ORG_UPLOAD_QUOTA_BYTES, UPLOAD_ROUTES } from "./http";
import { cleanupUploads, createUploadGrant, storedBytes } from "./service";

const HOUR = 3_600_000;
const POOL_SIZE = 8;

type SendOptions = {
	actor?: Actor;
	headers?: Record<string, string>;
	/** `null` sends no Origin header. */
	origin?: string | null;
	ip?: string;
};

type Sent = { status: number; json: Record<string, unknown> };

describe("uploads", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let viewer: Actor;
	let other: Actor;
	let nodeId: string;
	let envId: string;
	let projectId: string;
	let ipCounter = 0;
	/** Uploads are limited per user, so everyday requests rotate through several members of the organization. */
	const pool: Actor[] = [];
	let poolIndex = 0;

	const uploadsDir = () => join(h.dataDir, "uploads");
	const filesOnDisk = () => readdir(uploadsDir()).catch(() => []);
	const rows = (orgId = owner.orgId) =>
		h.db.db.select().from(upload).where(eq(upload.organizationId, orgId));

	const zip = (extra: Array<{ name: string; content: string }> = []) =>
		buildZip([
			{ name: "Dockerfile", content: "FROM scratch\n" },
			{ name: "app/main.js", content: "console.log('hi')\n" },
			...extra,
		]);

	/** One request to the real app. Every request gets its own address so the per-IP limit never interferes. */
	const send = async (body: RequestInit["body"], opts: SendOptions = {}): Promise<Sent> => {
		const actor = opts.actor ?? pool[poolIndex++ % pool.length] ?? owner;
		const headers: Record<string, string> = {
			"x-forwarded-for": opts.ip ?? `198.51.100.${(ipCounter++ % 250) + 1}`,
			...opts.headers,
		};
		if (!headers.authorization) headers.cookie ??= actor.cookie;
		if (opts.origin !== null) headers.origin = opts.origin ?? BASE_URL;
		const init: RequestInit & { duplex?: "half" } = {
			method: "POST",
			body,
			headers,
			duplex: "half",
		};
		const res = await h.app.fetch(new Request(`${BASE_URL}/api/uploads`, init));
		return { status: res.status, json: (await res.json()) as Record<string, unknown> };
	};
	const keyed = (key: string, body: RequestInit["body"], opts: SendOptions = {}) => {
		const { cookie: _drop, ...rest } = opts.headers ?? {};
		return send(body, {
			...opts,
			headers: { ...rest, authorization: `Bearer ${key}` },
			origin: null,
		});
	};

	const stream = (total: number, chunk = 1024 * 1024): ReadableStream<Uint8Array> => {
		let sent = 0;
		return new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent >= total) {
					controller.close();
					return;
				}
				const size = Math.min(chunk, total - sent);
				controller.enqueue(new Uint8Array(size));
				sent += size;
			},
		});
	};

	const store = async (body: Buffer = zip(), opts: SendOptions = {}) => {
		const res = await send(body, opts);
		if (res.status !== 201)
			throw new Error(`upload failed ${res.status}: ${JSON.stringify(res.json)}`);
		return res.json as { uploadId: string; sha256: string; size: number; entries: number };
	};

	beforeAll(async () => {
		h = await createHarness({ WCWS_TRUST_PROXY: "true" });
		const orgId = await h.createOrg("Uploads");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		for (let i = 0; i < POOL_SIZE; i++) pool.push(await h.addUser(orgId, "developer", `pool${i}`));
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		nodeId = await h.addNode(orgId);
		const project = await owner.caller.project.create({ name: "Drops" });
		projectId = project.id;
		envId = (await owner.caller.environment.create({ projectId, name: "Production" })).id;
	});
	afterAll(async () => {
		await h.close();
	});

	const uploadSource = (uploadId: string, over: Record<string, unknown> = {}) => ({
		type: "upload" as const,
		uploadId,
		rootDir: ".",
		build: { type: "dockerfile" as const, dockerfilePath: "Dockerfile", args: {} },
		...over,
	});

	describe("POST /api/uploads", () => {
		it("is mounted where the contract says", async () => {
			for (const route of UPLOAD_ROUTES) {
				const res = await h.app.fetch(
					new Request(`${BASE_URL}${route.path}`, { method: route.method }),
				);
				// Mounted: it answers for itself (401 without credentials), not with the catch-all 404.
				expect(res.status).toBe(401);
			}
			const limit = DEFAULT_ROUTE_LIMITS.find((l) => l.name === "upload");
			expect(limit?.match("POST", "/api/uploads")).toBe(true);
			expect(limit?.match("GET", "/api/uploads")).toBe(false);
		});

		it("streams a zip to disk with its digest, validates it and lists it", async () => {
			const bytes = zip();
			const res = await send(bytes, { headers: { "x-upload-filename": "my%20site.zip" } });
			expect(res.status).toBe(201);
			expect(res.json).toMatchObject({
				sha256: createHash("sha256").update(bytes).digest("hex"),
				size: bytes.length,
				entries: 2,
				format: "zip",
				detected: { dockerfile: true, packageJson: false, indexHtml: false },
			});
			const id = String(res.json.uploadId);
			expect(id).toMatch(/^upl_[0-9a-z]{20}$/);
			const file = join(uploadsDir(), `${id}.bin`);
			expect((await readFile(file)).equals(bytes)).toBe(true);
			expect((await stat(file)).mode & 0o777).toBe(0o600);
			expect((await filesOnDisk()).filter((f) => f.endsWith(".part"))).toEqual([]);

			const [row] = await h.db.db.select().from(upload).where(eq(upload.id, id));
			expect(row).toMatchObject({
				organizationId: owner.orgId,
				filename: "my site.zip",
				format: "zip",
				entries: 2,
				createdBy: expect.any(String),
			});
			const trail = await owner.caller.audit.list({ action: "upload.create" });
			expect(trail.items.find((a) => a.resourceId === id)?.metadata).toMatchObject({
				size: bytes.length,
				format: "zip",
			});
			const listed = await owner.caller.upload.list({});
			expect(listed.items.find((u) => u.id === id)).toMatchObject({
				filename: "my site.zip",
				inUse: false,
				usedBy: [],
			});
		});

		it("accepts a tar.gz and detects a single top-level directory as the root", async () => {
			const bytes = buildTarGz([
				{ name: "site/", type: "dir" },
				{ name: "site/index.html", content: "<h1>hi</h1>" },
			]);
			const res = await send(bytes);
			expect(res.status).toBe(201);
			expect(res.json).toMatchObject({
				format: "tar.gz",
				detected: { indexHtml: true, rootDir: "site" },
			});
		});

		it("keeps only a display name from the filename header, never a path", () => {
			expect(displayFilename("../../etc/passwd")).toBe("passwd");
			expect(displayFilename("C:\\temp\\site.zip")).toBe("site.zip");
			expect(displayFilename("a\u0000b.zip")).toBe("ab.zip");
			expect(displayFilename("x".repeat(400))?.length).toBe(255);
			expect(displayFilename("")).toBeNull();
			expect(displayFilename(undefined)).toBeNull();
		});

		it("refuses a body over the cap while streaming, and one that announces too much up front", async () => {
			const before = await filesOnDisk();
			const streamed = await send(stream(UPLOAD_MAX_BYTES + 1024 * 1024));
			expect(streamed.status).toBe(413);
			expect(await filesOnDisk()).toEqual(before);

			const announced = await send(zip(), {
				headers: { "content-length": String(UPLOAD_MAX_BYTES + 1) },
			}).catch(() => null);
			// Some runtimes refuse to let a caller lie about the length; when it goes through it must be a 413.
			if (announced) expect([400, 413]).toContain(announced.status);
			expect(await filesOnDisk()).toEqual(before);
		});

		it("refuses a decompression bomb, a path traversal, a symlink out of the tree and hostile tar entries", async () => {
			const before = await filesOnDisk();
			const hostile: Array<[string, Buffer, RegExp]> = [
				[
					"zip bomb",
					buildZip([{ name: "zeros.bin", content: Buffer.alloc(40 * 1024 * 1024) }]),
					/bomb/i,
				],
				[
					"tar.gz bomb",
					gzipSync(buildTar([{ name: "zeros.bin", content: Buffer.alloc(64 * 1024 * 1024) }])),
					/bomb/i,
				],
				["zip traversal", buildZip([{ name: "../evil.txt", content: "x" }]), /not acceptable/],
				[
					"tar traversal",
					buildTarGz([{ name: "../../etc/cron.d/x", content: "x" }]),
					/not acceptable/,
				],
				[
					"zip symlink",
					buildZip([{ name: "l", content: "/etc/passwd", unixMode: 0o120777 }]),
					/not acceptable/,
				],
				[
					"tar symlink out of the tree",
					buildTarGz([{ name: "l", type: "symlink", linkname: "../../.." }]),
					/not acceptable/,
				],
				[
					"tar write below a symlink",
					buildTarGz([
						{ name: "d/l", type: "symlink", linkname: "." },
						{ name: "d/l/x", content: "x" },
					]),
					/not acceptable/,
				],
				["tar device", buildTarGz([{ name: "dev0", type: "char" }]), /not acceptable/],
				[
					"tar setuid file",
					buildTarGz([{ name: "su", content: "x", mode: 0o4755 }]),
					/not acceptable/,
				],
			];
			for (const [label, bytes, message] of hostile) {
				const res = await send(bytes);
				expect(res.status, label).toBe(400);
				expect(String(res.json.error), label).toMatch(message);
			}
			expect(await filesOnDisk()).toEqual(before);
		});

		it("recognises archives by content: wrong types are refused and leave nothing behind", async () => {
			const before = await filesOnDisk();
			const rowsBefore = (await rows()).length;
			const wrong: Array<[string, Buffer, number]> = [
				["plain text", Buffer.from("just some text"), 415],
				["a PNG", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(64)]), 415],
				["a zip name on text", Buffer.from("PK is not enough"), 415],
				[
					"a zip signature followed by junk",
					Buffer.concat([Buffer.from("PK\x03\x04"), randomBytes(200)]),
					400,
				],
				[
					"gzip of something that is not a tar",
					gzipSync(Buffer.from("hello, not a tar".repeat(100))),
					400,
				],
				["an empty zip", buildZip([]), 400],
			];
			for (const [label, bytes, status] of wrong) {
				const res = await send(bytes, { headers: { "x-upload-filename": "site.zip" } });
				expect(res.status, label).toBe(status);
			}
			expect((await send(Buffer.alloc(0))).status).toBe(400);
			expect(await filesOnDisk()).toEqual(before);
			expect(await rows()).toHaveLength(rowsBefore);
		});

		it("cleans up after a connection that breaks mid-upload", async () => {
			const before = await filesOnDisk();
			let sent = 0;
			const broken = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent++ < 3) controller.enqueue(zip().subarray(0, 8));
					else controller.error(new Error("connection reset"));
				},
			});
			const res = await send(broken).catch(() => ({ status: 400, json: {} }));
			expect(res.status).toBe(400);
			expect(await filesOnDisk()).toEqual(before);
		});

		it("needs a signed-in caller with service:create or service:update", async () => {
			const bytes = zip();
			expect((await send(bytes, { headers: { cookie: "" }, actor: owner })).status).toBe(401);
			expect((await send(bytes, { actor: viewer })).status).toBe(403);
			expect((await send(bytes, { actor: developer })).status).toBe(201);

			const readOnly = await h.addUser(
				owner.orgId,
				await h.addCustomRole(owner.orgId, ["service:read"], "read-only"),
				"reader",
			);
			expect((await send(bytes, { actor: readOnly })).status).toBe(403);
			const updater = await h.addUser(
				owner.orgId,
				await h.addCustomRole(owner.orgId, ["service:update"], "updater"),
				"updater",
			);
			expect((await send(bytes, { actor: updater })).status).toBe(201);
		});

		it("accepts an API key without an Origin and enforces its scope", async () => {
			const bytes = zip();
			const allowed = await owner.caller.me.apiKeys.create({
				name: "uploader",
				permissions: ["service:create"],
			});
			const res = await keyed(allowed.key, bytes);
			expect(res.status).toBe(201);
			const trail = await owner.caller.audit.list({ action: "upload.create" });
			expect(trail.items.find((a) => a.resourceId === res.json.uploadId)).toMatchObject({
				actorType: "apiKey",
				actorId: allowed.id,
			});
			const narrow = await owner.caller.me.apiKeys.create({
				name: "reader",
				permissions: ["service:read"],
			});
			expect((await keyed(narrow.key, bytes)).status).toBe(403);
			expect((await keyed("wcws_not-a-key", bytes)).status).toBe(401);
		});

		it("applies the Origin rule of every state-changing route", async () => {
			const bytes = zip();
			expect((await send(bytes, { origin: "https://evil.example" })).status).toBe(403);
			expect((await send(bytes, { origin: null })).status).toBe(403);
			expect((await send(bytes, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
			expect((await send(bytes, { origin: BASE_URL })).status).toBe(201);
		});

		it("rate limits per user, with a Retry-After", async () => {
			const limited = await h.addUser(owner.orgId, "developer", "burst");
			const bytes = zip();
			let last: Sent | undefined;
			for (let i = 0; i < 21; i++) last = await send(bytes, { actor: limited });
			expect(last?.status).toBe(429);
			const again = await h.app.fetch(
				new Request(`${BASE_URL}/api/uploads`, {
					method: "POST",
					body: bytes,
					headers: {
						cookie: limited.cookie,
						origin: BASE_URL,
						"x-forwarded-for": "198.51.100.251",
					},
				}),
			);
			expect(again.status).toBe(429);
			expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(0);
		});

		it("stops an organization that stores too much", async () => {
			const filler = "upl_00000000000000000fill";
			await h.db.db.insert(upload).values({
				id: filler,
				organizationId: owner.orgId,
				sha256: "0".repeat(64),
				sizeBytes: ORG_UPLOAD_QUOTA_BYTES - 1024,
				format: "zip",
				entries: 1,
				summary: {
					preview: [],
					detected: { dockerfile: false, packageJson: false, indexHtml: false, rootDir: null },
				},
			});
			try {
				expect((await storedBytes(h.deps.db, owner.orgId)) > ORG_UPLOAD_QUOTA_BYTES - 2048).toBe(
					true,
				);
				expect((await send(zip())).status).toBe(413);
				// Another organization is not affected by it.
				expect((await send(zip(), { actor: other })).status).toBe(201);
			} finally {
				await h.db.db.delete(upload).where(eq(upload.id, filler));
			}
		});

		it("keeps the 4 MiB limit on every other API route", async () => {
			const res = await h.app.fetch(
				new Request(`${BASE_URL}/api/trpc/project.list`, {
					method: "POST",
					body: new Uint8Array(5 * 1024 * 1024),
					headers: { cookie: owner.cookie, origin: BASE_URL, "content-type": "application/json" },
				}),
			);
			expect(res.status).toBe(413);
		});
	});

	describe("the upload router", () => {
		it("lists and reads only the caller's organization, and refuses viewers deleting", async () => {
			const mine = await store();
			const theirs = await store(zip(), { actor: other });
			const ids = (await owner.caller.upload.list({ limit: 200 })).items.map((u) => u.id);
			expect(ids).toContain(mine.uploadId);
			expect(ids).not.toContain(theirs.uploadId);
			const theirIds = (await other.caller.upload.list({})).items.map((u) => u.id);
			expect(theirIds).toContain(theirs.uploadId);
			expect(theirIds).not.toContain(mine.uploadId);

			expect(await codeOf(() => other.caller.upload.get({ id: mine.uploadId }))).toBe("NOT_FOUND");
			expect(await codeOf(() => other.caller.upload.delete({ id: mine.uploadId }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => owner.caller.upload.get({ id: theirs.uploadId }))).toBe(
				"NOT_FOUND",
			);
			expect(await codeOf(() => viewer.caller.upload.get({ id: mine.uploadId }))).toBe("OK");
			expect(await codeOf(() => viewer.caller.upload.delete({ id: mine.uploadId }))).toBe(
				"FORBIDDEN",
			);
			expect(await codeOf(() => h.anon.upload.list({}))).toBe("UNAUTHORIZED");
			expect(await filesOnDisk()).toContain(`${mine.uploadId}.bin`);
		});

		it("paginates newest first", async () => {
			for (let i = 0; i < 3; i++) await store(zip([{ name: `n${i}.txt`, content: String(i) }]));
			const first = await owner.caller.upload.list({ limit: 2 });
			expect(first.items).toHaveLength(2);
			expect(first.nextCursor).not.toBeNull();
			const second = await owner.caller.upload.list({ limit: 2, cursor: first.nextCursor ?? "" });
			expect(second.items.every((u) => !first.items.some((f) => f.id === u.id))).toBe(true);
		});

		it("deletes an unused upload with its file, audited, and refuses one a service builds from", async () => {
			const used = await store();
			const spare = await store();
			const svc = await owner.caller.service.create({
				environmentId: envId,
				name: "dropped",
				spec: sampleSpec(nodeId, { source: uploadSource(used.uploadId) }),
			});
			const dto = await owner.caller.upload.get({ id: used.uploadId });
			expect(dto).toMatchObject({
				inUse: true,
				usedBy: [{ serviceId: svc.id, serviceName: "dropped" }],
			});
			expect(await codeOf(() => owner.caller.upload.delete({ id: used.uploadId }))).toBe(
				"CONFLICT",
			);
			expect(await filesOnDisk()).toContain(`${used.uploadId}.bin`);

			expect(await owner.caller.upload.delete({ id: spare.uploadId })).toEqual({ ok: true });
			expect(await filesOnDisk()).not.toContain(`${spare.uploadId}.bin`);
			expect(await codeOf(() => owner.caller.upload.get({ id: spare.uploadId }))).toBe("NOT_FOUND");
			const trail = await owner.caller.audit.list({ action: "upload.delete" });
			expect(trail.items.find((a) => a.resourceId === spare.uploadId)).toMatchObject({
				actorType: "user",
			});

			// Pointing the service at another source frees the archive.
			await owner.caller.service.update({
				id: svc.id,
				spec: sampleSpec(nodeId),
			});
			expect(await owner.caller.upload.delete({ id: used.uploadId })).toEqual({ ok: true });
			expect(await filesOnDisk()).not.toContain(`${used.uploadId}.bin`);
		});
	});

	describe("upload sources in services", () => {
		it("accepts an upload of the organization and refuses a missing one or another organization's", async () => {
			const mine = await store();
			const theirs = await store(zip(), { actor: other });
			const ok = await owner.caller.service.create({
				environmentId: envId,
				name: "from-zip",
				spec: sampleSpec(nodeId, { source: uploadSource(mine.uploadId) }),
			});
			expect(ok.name).toBe("from-zip");

			for (const [label, uploadId] of [
				["another organization's upload", theirs.uploadId],
				["an unknown upload", "upl_doesnotexistdoesnot"],
			] as const) {
				const code = await codeOf(() =>
					owner.caller.service.create({
						environmentId: envId,
						name: `bad-${label.length}`,
						spec: sampleSpec(nodeId, { source: uploadSource(uploadId) }),
					}),
				);
				expect(code, label).not.toBe("OK");
			}
			const preflight = await owner.caller.service.preflight({
				environmentId: envId,
				spec: sampleSpec(nodeId, { source: uploadSource(theirs.uploadId) }),
			});
			expect(JSON.stringify(preflight)).toContain("UPLOAD_NOT_FOUND");
			// The same id in the other organization's own project is fine for them.
			expect(await codeOf(() => other.caller.upload.get({ id: theirs.uploadId }))).toBe("OK");
		});

		it("updates a service to an upload only when the upload is the caller's", async () => {
			const mine = await store();
			const theirs = await store(zip(), { actor: other });
			const svc = await owner.caller.service.create({
				environmentId: envId,
				name: "switcher",
				spec: sampleSpec(nodeId),
			});
			expect(
				await codeOf(() =>
					owner.caller.service.update({
						id: svc.id,
						spec: sampleSpec(nodeId, { source: uploadSource(theirs.uploadId) }),
					}),
				),
			).not.toBe("OK");
			expect(
				await codeOf(() =>
					owner.caller.service.update({
						id: svc.id,
						spec: sampleSpec(nodeId, { source: uploadSource(mine.uploadId) }),
					}),
				),
			).toBe("OK");
		});
	});

	describe("project bundles", () => {
		it("leaves upload services out of an export and says so; the importer warns", async () => {
			const proj = await owner.caller.project.create({ name: "Mixed" });
			const env = await owner.caller.environment.create({ projectId: proj.id, name: "Prod" });
			const mine = await store();
			await owner.caller.service.create({
				environmentId: env.id,
				name: "archive-app",
				spec: sampleSpec(nodeId, { source: uploadSource(mine.uploadId) }),
			});
			await owner.caller.service.create({
				environmentId: env.id,
				name: "image-app",
				spec: sampleSpec(nodeId),
			});
			const bundle = await owner.caller.project.export({ projectId: proj.id });
			expect(bundle.services.map((s) => s.name)).toEqual(["image-app"]);
			expect(bundle.omitted).toEqual([
				{ environmentRef: expect.any(String), service: "archive-app", reason: "upload_source" },
			]);
			expect(JSON.stringify(bundle)).not.toContain(mine.uploadId);

			const imported = await owner.caller.project.import({
				bundle,
				nodeMap: { "node-1": nodeId },
				projectSlug: "mixed-copy",
				idempotencyKey: "upload-bundle-import-1",
			});
			expect(imported.warnings.join("\n")).toContain("archive-app");
			expect(imported.warnings.join("\n")).toContain("uploaded archive");
			expect(imported.services.map((s) => s.name)).toEqual(["image-app"]);
		});

		it("refuses a hand-made bundle that carries an upload source", async () => {
			const proj = await owner.caller.project.create({ name: "Crafted" });
			const env = await owner.caller.environment.create({ projectId: proj.id, name: "Prod" });
			await owner.caller.service.create({
				environmentId: env.id,
				name: "plain",
				spec: sampleSpec(nodeId),
			});
			const bundle = await owner.caller.project.export({ projectId: proj.id });
			const [first] = bundle.services;
			if (!first) throw new Error("expected a service");
			const crafted = {
				...bundle,
				services: [
					{ ...first, spec: { ...first.spec, source: uploadSource("upl_fromanotherorgxxxxx") } },
				],
			};
			expect(
				await codeOf(() =>
					owner.caller.project.import({
						bundle: crafted,
						nodeMap: { "node-1": nodeId },
						projectSlug: "crafted-copy",
						idempotencyKey: "upload-bundle-import-2",
					}),
				),
			).toBe("BAD_REQUEST");
		});
	});

	describe("clean up", () => {
		const age = async (id: string, hours: number) => {
			const at = new Date(Date.now() - hours * HOUR);
			await h.db.db.update(upload).set({ createdAt: at }).where(eq(upload.id, id));
		};

		it("removes expired uploads nothing builds from, keeps the rest, and audits it", async () => {
			const expired = await store();
			const fresh = await store();
			const attached = await store();
			await owner.caller.service.create({
				environmentId: envId,
				name: "keeps-its-source",
				spec: sampleSpec(nodeId, { source: uploadSource(attached.uploadId) }),
			});
			await age(expired.uploadId, UPLOAD_TTL_HOURS + 1);
			await age(attached.uploadId, UPLOAD_TTL_HOURS + 1);
			await age(fresh.uploadId, UPLOAD_TTL_HOURS - 1);

			const result = await cleanupUploads(h.deps.db, h.deps.config);
			expect(result.removed).toBeGreaterThanOrEqual(1);
			const left = (await rows()).map((r) => r.id);
			expect(left).not.toContain(expired.uploadId);
			expect(left).toContain(fresh.uploadId);
			expect(left).toContain(attached.uploadId);
			const files = await filesOnDisk();
			expect(files).not.toContain(`${expired.uploadId}.bin`);
			expect(files).toContain(`${fresh.uploadId}.bin`);
			expect(files).toContain(`${attached.uploadId}.bin`);
			const trail = await h.db.db
				.select()
				.from(auditLog)
				.where(
					and(eq(auditLog.action, "upload.delete"), eq(auditLog.resourceId, expired.uploadId)),
				);
			expect(trail[0]).toMatchObject({ actorType: "system", actorLabel: "upload-cleanup" });
			expect(trail[0]?.metadata).toMatchObject({ reason: "expired" });
		});

		it("sweeps crashed partial files, ownerless stored files and expired grants, leaving live ones", async () => {
			const kept = await store();
			const partOld = join(uploadsDir(), "upl_aaaaaaaaaaaaaaaaaaaa.part");
			const partNew = join(uploadsDir(), "upl_bbbbbbbbbbbbbbbbbbbb.part");
			const binOrphan = join(uploadsDir(), "upl_cccccccccccccccccccc.bin");
			const binNewOrphan = join(uploadsDir(), "upl_dddddddddddddddddddd.bin");
			const foreign = join(uploadsDir(), "notes.txt");
			for (const f of [partOld, partNew, binOrphan, binNewOrphan, foreign]) await writeFile(f, "x");
			const old = new Date(Date.now() - 3 * HOUR);
			for (const f of [partOld, binOrphan]) await utimes(f, old, old);

			const grant = await createUploadGrant(h.deps.db, h.deps.config, {
				organizationId: owner.orgId,
				uploadId: kept.uploadId,
				nodeId,
				deploymentId: "dep_x",
			});
			await h.db.db
				.update(uploadGrant)
				.set({ expiresAt: new Date(Date.now() - 48 * HOUR) })
				.where(eq(uploadGrant.id, grant.grantId));
			const live = await createUploadGrant(h.deps.db, h.deps.config, {
				organizationId: owner.orgId,
				uploadId: kept.uploadId,
				nodeId,
				deploymentId: "dep_y",
			});

			const result = await cleanupUploads(h.deps.db, h.deps.config);
			expect(result.strayFiles).toBeGreaterThanOrEqual(2);
			expect(result.grants).toBeGreaterThanOrEqual(1);
			const files = await filesOnDisk();
			expect(files).not.toContain("upl_aaaaaaaaaaaaaaaaaaaa.part");
			expect(files).not.toContain("upl_cccccccccccccccccccc.bin");
			// Young partial files may still be streaming, young orphans may be mid-insert, strangers are not ours.
			expect(files).toContain("upl_bbbbbbbbbbbbbbbbbbbb.part");
			expect(files).toContain("upl_dddddddddddddddddddd.bin");
			expect(files).toContain("notes.txt");
			expect(files).toContain(`${kept.uploadId}.bin`);
			const grants = await h.db.db.select().from(uploadGrant);
			expect(grants.map((g) => g.id)).toEqual(expect.arrayContaining([live.grantId]));
			expect(grants.map((g) => g.id)).not.toContain(grant.grantId);
		});

		it("never builds a grant for a file that is missing or another organization's upload", async () => {
			const mine = await store();
			await expect(
				createUploadGrant(h.deps.db, h.deps.config, {
					organizationId: other.orgId,
					uploadId: mine.uploadId,
					nodeId,
					deploymentId: "dep_z",
				}),
			).rejects.toThrow(/no longer exists/);
			await h.db.db
				.update(upload)
				.set({ sizeBytes: mine.size + 1 })
				.where(eq(upload.id, mine.uploadId));
			await expect(
				createUploadGrant(h.deps.db, h.deps.config, {
					organizationId: owner.orgId,
					uploadId: mine.uploadId,
					nodeId,
					deploymentId: "dep_z",
				}),
			).rejects.toThrow(/missing or damaged/);
			await h.db.db
				.update(upload)
				.set({ sizeBytes: mine.size })
				.where(eq(upload.id, mine.uploadId));
			expect(
				await h.db.db.select().from(service).where(eq(service.organizationId, other.orgId)),
			).toEqual([]);
		});
	});
});
