import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import { auditLog, databaseDump, databaseImport, node } from "@wcws/db";
import { DUMP_MAX_BYTES, DUMP_PART_MAX_BYTES, DUMP_READY_TTL_HOURS, newId } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Actor, BASE_URL, codeOf, createHarness, type Harness } from "../../../test/harness";
import { DEFAULT_ROUTE_LIMITS } from "../../http/rate-limit";
import { setDeployEngine } from "../template/engine-port";
import { RecordingEngine } from "../template/testing";
import { dumpFit, sniffDump } from "./dump-format";
import { DUMP_ROUTES } from "./dump-http";
import { cleanupDumps, ORG_DUMP_QUOTA_BYTES } from "./dump-store";

const HOUR = 3_600_000;
const PG_SQL = (version = "16.4") =>
	Buffer.from(
		`--\n-- PostgreSQL database dump\n--\n\n-- Dumped from database version ${version} (Debian)\n-- Dumped by pg_dump version ${version}\n\nCREATE TABLE a (x integer);\n`,
	);
const MYSQL_SQL = Buffer.from(
	"-- MySQL dump 10.13  Distrib 8.0.36, for Linux (x86_64)\n--\n-- Host: old    Database: shop\n",
);
const PG_CUSTOM = Buffer.concat([
	Buffer.from("PGDMP"),
	Buffer.from([1, 15, 0, 4, 8, 3]),
	Buffer.alloc(64),
]);
const MONGO_ARCHIVE = Buffer.concat([Buffer.from([0x6d, 0xe2, 0x99, 0x81]), Buffer.alloc(64)]);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("dump formats", () => {
	it("tells the supported formats from the first bytes, through gzip too", () => {
		expect(sniffDump(PG_CUSTOM)).toMatchObject({ ok: true, format: "pg-custom" });
		expect(sniffDump(MONGO_ARCHIVE)).toMatchObject({ ok: true, format: "mongo-archive" });
		expect(sniffDump(gzipSync(MONGO_ARCHIVE))).toMatchObject({
			ok: true,
			format: "mongo-archive-gz",
		});
		expect(sniffDump(PG_SQL("17.2"))).toEqual({
			ok: true,
			format: "sql",
			dialect: "postgres",
			version: "17.2",
		});
		expect(sniffDump(gzipSync(MYSQL_SQL))).toMatchObject({
			ok: true,
			format: "sql-gz",
			dialect: "mysql",
		});
		expect(
			sniffDump(Buffer.from("/*M!999999\\- enable the sandbox mode */ \n-- MariaDB dump 10.19\n")),
		).toMatchObject({ format: "sql", dialect: "mariadb" });
		expect(sniffDump(Buffer.from("CREATE TABLE t (x int);\n"))).toMatchObject({
			format: "sql",
			dialect: null,
		});
	});

	it("refuses what it has no restore command for, and says what to upload instead", () => {
		const tar = Buffer.alloc(512);
		tar.write("ustar", 257, "ascii");
		const refused = (bytes: Buffer) => {
			const sniff = sniffDump(bytes);
			return sniff.ok ? "accepted" : sniff.reason;
		};
		expect(refused(Buffer.alloc(0))).toContain("empty");
		expect(refused(Buffer.from("REDIS0011"))).toContain("connection URL");
		expect(refused(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toContain("Unzip");
		expect(refused(tar)).toContain("--format=custom");
		expect(refused(Buffer.from("BZh91AY&SY"))).toContain("bzip2");
		expect(refused(gzipSync(PG_CUSTOM))).toContain("already compressed");
		expect(refused(Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]))).toContain("cannot be unpacked");
		expect(refused(Buffer.from([7, 0, 9, 0, 250, 0, 1]))).toContain("does not recognise");
	});

	it("matches a dump against the database it is for", () => {
		const fit = (
			bytes: Buffer,
			engine: "postgres" | "mysql" | "mariadb" | "mongo",
			version: string,
		) => {
			const sniff = sniffDump(bytes);
			if (!sniff.ok) throw new Error(sniff.reason);
			return dumpFit(sniff, { engine, version }).ok;
		};
		expect(fit(PG_CUSTOM, "postgres", "16")).toBe(true);
		expect(fit(PG_CUSTOM, "mysql", "8.0")).toBe(false);
		expect(fit(MONGO_ARCHIVE, "postgres", "16")).toBe(false);
		expect(fit(MONGO_ARCHIVE, "mongo", "7.0")).toBe(true);
		expect(fit(PG_SQL(), "mysql", "8.0")).toBe(false);
		expect(fit(MYSQL_SQL, "postgres", "16")).toBe(false);
		expect(fit(MYSQL_SQL, "mariadb", "11.4")).toBe(true);
		// A dump of a newer PostgreSQL major is refused, as an import from a running server would be.
		expect(fit(PG_SQL("17.2"), "postgres", "16")).toBe(false);
		expect(fit(PG_SQL("16.4"), "postgres", "17")).toBe(true);
		expect(fit(Buffer.from("CREATE TABLE t (x int);\n"), "postgres", "16")).toBe(true);
	});
});

type Opened = { dumpId: string; token: string; path: string };
type Reply = { status: number; json: Record<string, unknown> };

describe("dump upload", () => {
	let h: Harness;
	let owner: Actor;
	let developer: Actor;
	let other: Actor;
	let nodeId: string;
	let envId: string;
	let counter = 0;

	const dumpsDir = () => join(h.dataDir, "dumps");
	const files = () => readdir(dumpsDir()).catch(() => [] as string[]);
	const row = async (dumpId: string) =>
		(await h.db.db.select().from(databaseDump).where(eq(databaseDump.id, dumpId)))[0];

	const createDatabase = async (engine: "postgres" | "mysql" | "redis" = "postgres") =>
		(
			await owner.caller.database.create({
				environmentId: envId,
				nodeId,
				engine,
				name: `dmp-${++counter}`,
			})
		).id;

	const open = async (id: string, filename?: string): Promise<Opened> => {
		const created = await owner.caller.database.importDumpCreate({ id, filename });
		return {
			dumpId: created.dump.id,
			token: created.token,
			path: new URL(created.uploadUrl).pathname,
		};
	};

	const send = async (
		method: "PUT" | "POST",
		path: string,
		token: string | null,
		body?: RequestInit["body"],
	): Promise<Reply> => {
		// curl and the browser announce the size of a part; a streamed body in these tests does not.
		const init: RequestInit & { duplex?: "half" } = {
			method,
			body,
			headers: {
				...(token ? { authorization: `Bearer ${token}` } : {}),
				...(Buffer.isBuffer(body) ? { "content-length": String(body.length) } : {}),
			},
			duplex: "half",
		};
		const res = await h.app.fetch(new Request(`${BASE_URL}${path}`, init));
		return { status: res.status, json: (await res.json()) as Record<string, unknown> };
	};
	const part = (o: Opened, offset: number, bytes: Buffer, token = o.token) =>
		send("PUT", `${o.path}?offset=${offset}`, token, bytes);
	const complete = (o: Opened) => send("POST", `${o.path}/complete`, o.token);

	beforeAll(async () => {
		h = await createHarness();
		const orgId = await h.createOrg("Dumps");
		owner = await h.addUser(orgId, "owner");
		developer = await h.addUser(orgId, "developer");
		other = await h.addUser(await h.createOrg("Elsewhere"), "owner", "other");
		nodeId = await h.addNode(orgId);
		await h.db.db
			.update(node)
			.set({ capabilities: ["dumpImport"] })
			.where(eq(node.id, nodeId));
		const project = await owner.caller.project.create({ name: "Shop" });
		envId = (await owner.caller.environment.create({ projectId: project.id, name: "Prod" })).id;
		vi.spyOn(h.deps.limiter, "hit").mockReturnValue({ ok: true });
		setDeployEngine(new RecordingEngine(h.db.db));
	});
	afterAll(async () => {
		setDeployEngine(null);
		await h.close();
	});

	it("is mounted where the contract says, outside the body cap of ordinary routes", async () => {
		for (const route of DUMP_ROUTES) {
			const res = await h.app.fetch(
				new Request(`${BASE_URL}${route.path.replace(":id", "dmp_00000000000000000000")}`, {
					method: route.method,
				}),
			);
			// Mounted: the script is served, and the token routes answer for themselves, not with the catch-all 404.
			expect(res.status).toBe(route.method === "GET" ? 200 : 401);
		}
		const limit = DEFAULT_ROUTE_LIMITS.find((l) => l.name === "database-dump");
		expect(limit?.match("PUT", "/api/database-dumps/dmp_x")).toBe(true);
		expect(limit?.match("POST", "/api/uploads")).toBe(false);
	});

	it("takes a dump in parts, checks it at the end and keeps it for an import", async () => {
		const id = await createDatabase();
		const o = await open(id, "C:\\backups\\shop.sql");
		const bytes = PG_SQL();
		expect(await part(o, 0, bytes.subarray(0, 40))).toEqual({
			status: 200,
			json: { received: 40 },
		});
		expect((await owner.caller.database.importDump({ id }))?.sizeBytes).toBe(40);
		expect((await part(o, 40, bytes.subarray(40))).json).toEqual({ received: bytes.length });

		const done = await complete(o);
		expect(done).toEqual({
			status: 200,
			json: { sizeBytes: bytes.length, sha256: sha(bytes), format: "sql" },
		});
		// Asking again returns the same answer; adding to a complete dump is refused.
		expect(await complete(o)).toEqual(done);
		expect((await part(o, bytes.length, Buffer.from("x"))).status).toBe(409);

		const view = await owner.caller.database.importDump({ id });
		expect(view).toMatchObject({ status: "ready", format: "sql", filename: "shop.sql" });
		expect(Date.parse(view?.expiresAt ?? "")).toBeGreaterThan(
			Date.now() + (DUMP_READY_TTL_HOURS - 1) * HOUR,
		);
		expect((await readFile(join(dumpsDir(), `${o.dumpId}.bin`))).equals(bytes)).toBe(true);

		const stored = await row(o.dumpId);
		expect(JSON.stringify(stored)).not.toContain(o.token);
		const audits = (await h.db.db.select().from(auditLog)).filter((a) => a.resourceId === id);
		expect(audits.map((a) => a.action)).toEqual(
			expect.arrayContaining(["database.dump_create", "database.dump_ready"]),
		);
		expect(JSON.stringify(audits)).not.toContain(o.token);
	});

	it("answers an unknown dump, a wrong token and an expired one alike", async () => {
		const id = await createDatabase();
		const o = await open(id);
		const wrong = await part(o, 0, PG_SQL(), "A".repeat(43));
		expect(wrong.status).toBe(401);
		expect(
			await send("PUT", "/api/database-dumps/dmp_00000000000000000000?offset=0", o.token, PG_SQL()),
		).toEqual(wrong);
		expect(await send("PUT", `${o.path}?offset=0`, null, PG_SQL())).toEqual(wrong);
		await h.db.db
			.update(databaseDump)
			.set({ expiresAt: new Date(Date.now() - 1000) })
			.where(eq(databaseDump.id, o.dumpId));
		expect(await part(o, 0, PG_SQL())).toEqual(wrong);
		expect(await complete(o)).toEqual(wrong);
		expect((await row(o.dumpId))?.sizeBytes).toBe(0);
	});

	it("only appends where the upload stopped, and tells the uploader where that is", async () => {
		const id = await createDatabase();
		const o = await open(id);
		const bytes = PG_SQL();
		await part(o, 0, bytes.subarray(0, 30));
		// A part sent twice, and one that skips ahead: neither is stored.
		for (const offset of [0, 60]) {
			const refused = await part(o, offset, bytes.subarray(30));
			expect(refused.status).toBe(409);
			expect(refused.json.received).toBe(30);
		}
		// Bytes a cut-off part left behind are not part of the dump.
		await writeFile(
			join(dumpsDir(), `${o.dumpId}.bin`),
			Buffer.concat([bytes.subarray(0, 30), Buffer.from("garbage")]),
		);
		await part(o, 30, bytes.subarray(30));
		expect((await complete(o)).json.sha256).toBe(sha(bytes));
	});

	it("caps one part, and refuses an empty one", async () => {
		const id = await createDatabase();
		const o = await open(id);
		let sent = 0;
		const tooLong = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent > DUMP_PART_MAX_BYTES) return controller.close();
				controller.enqueue(new Uint8Array(1024 * 1024));
				sent += 1024 * 1024;
			},
		});
		const refused = await send("PUT", `${o.path}?offset=0`, o.token, tooLong);
		expect(refused.status).toBe(413);
		expect(refused.json.received).toBe(0);
		expect((await part(o, 0, Buffer.alloc(0))).status).toBe(400);
		expect((await send("PUT", o.path, o.token, PG_SQL())).status).toBe(400);
		expect((await complete(o)).status).toBe(400);
		// The upload is still usable after the refusals.
		expect((await part(o, 0, PG_SQL())).status).toBe(200);
	});

	it("stops at the largest dump and at what the organization may store", async () => {
		const id = await createDatabase();
		const o = await open(id);
		const setSize = (dumpId: string, sizeBytes: number) =>
			h.db.db.update(databaseDump).set({ sizeBytes }).where(eq(databaseDump.id, dumpId));
		// Ten bytes when five are left of the largest dump: refused before anything is written.
		await setSize(o.dumpId, DUMP_MAX_BYTES - 5);
		const tooBig = await part(o, DUMP_MAX_BYTES - 5, Buffer.alloc(10));
		expect(tooBig.status).toBe(413);
		expect(String(tooBig.json.error)).toContain("8 GiB");
		await setSize(o.dumpId, 0);

		// Another database of the organization already holds the whole allowance.
		const full = await open(await createDatabase());
		await setSize(full.dumpId, ORG_DUMP_QUOTA_BYTES);
		const overQuota = await part(o, 0, PG_SQL());
		expect(overQuota.status).toBe(413);
		expect(String(overQuota.json.error)).toContain("too many");
		await owner.caller.database.importDumpDelete({
			id: (await row(full.dumpId))?.serviceId ?? "",
		});
		expect((await part(o, 0, PG_SQL())).status).toBe(200);
	});

	it("discards a file the database cannot be filled from, with the reason", async () => {
		const cases: Array<[Buffer, string]> = [
			[Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]), "zip"],
			[MYSQL_SQL, "MySQL"],
			[PG_SQL("99.1"), "newer"],
		];
		for (const [bytes, reason] of cases) {
			const id = await createDatabase();
			const o = await open(id);
			await part(o, 0, bytes);
			const refused = await complete(o);
			expect(refused.status).toBe(415);
			expect(String(refused.json.error)).toContain(reason);
			expect(await owner.caller.database.importDump({ id })).toBeNull();
			expect(await files()).not.toContain(`${o.dumpId}.bin`);
			// The token died with the dump.
			expect((await complete(o)).status).toBe(401);
		}
	});

	it("keeps one dump per database: a new upload replaces the old one, and discarding removes it", async () => {
		const id = await createDatabase();
		const first = await open(id);
		await part(first, 0, PG_SQL());
		const second = await open(id);
		expect(await files()).not.toContain(`${first.dumpId}.bin`);
		expect((await part(first, 0, PG_SQL())).status).toBe(401);
		await part(second, 0, PG_SQL());
		await complete(second);
		expect(await owner.caller.database.importDumpDelete({ id })).toEqual({ ok: true });
		expect(await owner.caller.database.importDump({ id })).toBeNull();
		expect(await files()).not.toContain(`${second.dumpId}.bin`);
		expect(await owner.caller.database.importDumpDelete({ id })).toEqual({ ok: true });
		const actions = (await h.db.db.select().from(auditLog))
			.filter((a) => a.resourceId === id)
			.map((a) => a.action);
		expect(actions.filter((a) => a === "database.dump_delete")).toHaveLength(1);
	});

	it("opens an upload only where a dump can be imported, for those allowed to import", async () => {
		const id = await createDatabase();
		expect(await codeOf(() => developer.caller.database.importDumpCreate({ id }))).toBe(
			"FORBIDDEN",
		);
		expect(await codeOf(() => other.caller.database.importDumpCreate({ id }))).toBe("NOT_FOUND");
		expect(await codeOf(() => other.caller.database.importDump({ id }))).toBe("NOT_FOUND");
		const redis = await createDatabase("redis");
		expect(await codeOf(() => owner.caller.database.importDumpCreate({ id: redis }))).toBe(
			"BAD_REQUEST",
		);
		// An agent that cannot fetch a dump: refused before anything is uploaded.
		await h.db.db.update(node).set({ capabilities: [] }).where(eq(node.id, nodeId));
		try {
			expect(await codeOf(() => owner.caller.database.importDumpCreate({ id }))).toBe(
				"BAD_REQUEST",
			);
		} finally {
			await h.db.db
				.update(node)
				.set({ capabilities: ["dumpImport"] })
				.where(eq(node.id, nodeId));
		}
		// The dump of a running import is not replaced or discarded under it.
		const o = await open(id);
		await part(o, 0, PG_SQL());
		await complete(o);
		const importId = newId("dbi");
		await h.db.db.insert(databaseImport).values({
			id: importId,
			organizationId: owner.orgId,
			serviceId: id,
			sourceEngine: "postgres",
			sourceDump: { filename: null, format: "sql", sizeBytes: 1, sha256: "0".repeat(64) },
			options: { wipe: false, safetyBackup: false, timeoutSec: 3600, tls: "default" },
		});
		expect(await codeOf(() => owner.caller.database.importDumpCreate({ id }))).toBe("CONFLICT");
		expect(await codeOf(() => owner.caller.database.importDumpDelete({ id }))).toBe("CONFLICT");
		await h.db.db.delete(databaseImport).where(eq(databaseImport.id, importId));
	});

	it("cleans up dumps past their time and files without a row, never one an import is reading", async () => {
		const abandoned = await createDatabase();
		const a = await open(abandoned);
		await part(a, 0, PG_SQL());
		const imported = await createDatabase();
		const b = await open(imported);
		await part(b, 0, PG_SQL());
		await complete(b);
		const reading = await createDatabase();
		const c = await open(reading);
		await part(c, 0, PG_SQL());
		await complete(c);
		const importId = newId("dbi");
		await h.db.db.insert(databaseImport).values({
			id: importId,
			organizationId: owner.orgId,
			serviceId: reading,
			sourceEngine: "postgres",
			sourceDump: { filename: null, format: "sql", sizeBytes: 1, sha256: "0".repeat(64) },
			options: { wipe: false, safetyBackup: false, timeoutSec: 3600, tls: "default" },
		});
		const stray = join(dumpsDir(), "dmp_strayfile00000000000.bin");
		const fresh = join(dumpsDir(), "dmp_freshfile00000000000.bin");
		await writeFile(stray, "left behind");
		await writeFile(fresh, "being written");
		await utimes(stray, new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));

		// Now: only the file nobody owns and nobody is writing goes.
		await cleanupDumps(h.deps.db, h.deps.config);
		const now = await files();
		expect(now).not.toContain("dmp_strayfile00000000000.bin");
		expect(now).toEqual(
			expect.arrayContaining([
				"dmp_freshfile00000000000.bin",
				`${a.dumpId}.bin`,
				`${b.dumpId}.bin`,
				`${c.dumpId}.bin`,
			]),
		);
		// Past their time: the upload nobody finished and the dump nobody imported go, the one being read stays.
		await cleanupDumps(
			h.deps.db,
			h.deps.config,
			new Date(Date.now() + (DUMP_READY_TTL_HOURS + 1) * HOUR),
		);
		const later = await files();
		expect(later).not.toContain(`${a.dumpId}.bin`);
		expect(later).not.toContain(`${b.dumpId}.bin`);
		expect(later).toContain(`${c.dumpId}.bin`);
		expect(await row(a.dumpId)).toBeUndefined();
		expect(await row(c.dumpId)).toBeDefined();
		await h.db.db.delete(databaseImport).where(eq(databaseImport.id, importId));
	});

	describe("the upload script", () => {
		const hasTools = ["curl", "dd", "sed", "mktemp"].every(
			(tool) => spawnSync("which", [tool]).status === 0,
		);
		let server: Server;
		let origin: string;
		let scriptFile: string;

		beforeAll(async () => {
			server = createServer(getRequestListener(h.app.fetch));
			const listening = Promise.withResolvers<void>();
			server.listen(0, "127.0.0.1", listening.resolve);
			await listening.promise;
			origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			// What an operator does first: fetch the script from the server.
			scriptFile = join(h.dataDir, "berth-upload.sh");
			await writeFile(
				scriptFile,
				await (await fetch(`${origin}/api/database-dumps/upload.sh`)).text(),
			);
		});
		afterAll(async () => {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			server.closeAllConnections();
			await closed.promise;
		});

		/** Pipes `input` into the script, as `<dump command> | BERTH_UPLOAD_TOKEN=... sh berth-upload.sh <address>` does. */
		const runScript = async (o: Opened, token: string, input: Buffer) => {
			const child = spawn("sh", [scriptFile, `${origin}${o.path}`], {
				env: { ...process.env, BERTH_UPLOAD_TOKEN: token },
			});
			let stderr = "";
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			const exit = Promise.withResolvers<number | null>();
			child.once("close", (code) => exit.resolve(code));
			child.stdin.end(input);
			return { code: await exit.promise, stderr };
		};

		it.skipIf(!hasTools)(
			"sends a dump from a pipe in parts and ends the upload",
			async () => {
				const id = await createDatabase();
				const o = await open(id);
				// A little more than one part, so the script has to send two and continue at the right offset.
				const filler = Buffer.alloc(
					DUMP_PART_MAX_BYTES + 4096,
					"-- filler line of a plain SQL dump\n",
				);
				const bytes = Buffer.concat([PG_SQL(), filler]);
				const run = await runScript(o, o.token, bytes);
				expect(run).toMatchObject({ code: 0 });
				expect(run.stderr).toContain(`${bytes.length} bytes`);
				expect(await owner.caller.database.importDump({ id })).toMatchObject({
					status: "ready",
					sizeBytes: bytes.length,
					sha256: sha(bytes),
					format: "sql",
				});
			},
			120_000,
		);

		it.skipIf(!hasTools)(
			"stops with the server's reason when the token is not valid",
			async () => {
				const id = await createDatabase();
				const o = await open(id);
				const wrong = "B".repeat(43);
				const run = await runScript(o, wrong, PG_SQL());
				expect(run.code).toBe(1);
				expect(run.stderr).toContain("HTTP 401");
				expect(run.stderr).not.toContain(wrong);
				expect((await row(o.dumpId))?.sizeBytes).toBe(0);
			},
			60_000,
		);

		it.skipIf(!hasTools)(
			"refuses to run without a dump on standard input or without a token",
			async () => {
				const id = await createDatabase();
				const o = await open(id);
				expect((await runScript(o, o.token, Buffer.alloc(0))).stderr).toContain("nothing arrived");
				expect((await runScript(o, "", PG_SQL())).code).toBe(2);
				expect((await row(o.dumpId))?.sizeBytes).toBe(0);
			},
			60_000,
		);
	});
});
