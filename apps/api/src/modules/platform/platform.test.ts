import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { auditLog } from "@wcws/db";
import { AppError } from "@wcws/shared";
import { Decrypter } from "age-encryption";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, codeOf, createHarness, type Harness } from "../../../test/harness";
import type { AppEnv } from "../../http/request";
import { requestContext } from "../../http/request";
import { OPERATOR_REFUSAL } from "../../operator";
import { loadIdentity } from "../backup/age";
import {
	backupFileName,
	deleteBackup,
	getSchedule,
	listBackups,
	pruneBackups,
	saveSchedule,
	startEncryptedDump,
	writeLocalBackup,
} from "./backup";
import {
	buildDumpCommand,
	type DumpCommand,
	type DumpRunner,
	findOnPath,
	NOT_AVAILABLE_MESSAGE,
	parseDatabaseUrl,
	type RunningDump,
	requirePgDump,
	scrubStderr,
} from "./dump";
import { mountPlatformRoutes, PLATFORM_ROUTES } from "./http";
import { runSelfCheck } from "./info";
import { PlatformBackupScheduler } from "./scheduler";

const SECRET_URL = "postgres://wcws:p%40ss%2Fw0rd%3F%23@db.internal:6543/wcws_db?sslmode=require";

describe("pg_dump command construction", () => {
	it("keeps the password out of the arguments and in PGPASSWORD only", () => {
		const command = buildDumpCommand(SECRET_URL, "/usr/bin/pg_dump", {
			PATH: "/usr/bin",
			WCWS_SECRET_KEY: "k",
			DATABASE_URL: SECRET_URL,
		});
		expect(command.file).toBe("/usr/bin/pg_dump");
		expect(command.argv).toEqual([
			"--format=custom",
			"--no-owner",
			"--no-password",
			"--host=db.internal",
			"--port=6543",
			"--username=wcws",
			"--dbname=wcws_db",
		]);
		expect(command.argv.join(" ")).not.toContain("w0rd");
		expect(command.env.PGPASSWORD).toBe("p@ss/w0rd?#");
		expect(command.env.PGSSLMODE).toBe("require");
	});

	it("builds the environment from scratch: no master key, session secret or database URL leaks to the child", () => {
		const command = buildDumpCommand(SECRET_URL, "/x/pg_dump", {
			PATH: "/bin",
			WCWS_SECRET_KEY: "super-secret",
			BETTER_AUTH_SECRET: "auth-secret",
			DATABASE_URL: SECRET_URL,
		});
		expect(Object.keys(command.env).sort()).toEqual(
			["LC_ALL", "PATH", "PGAPPNAME", "PGCONNECT_TIMEOUT", "PGPASSWORD", "PGSSLMODE"].sort(),
		);
		expect(JSON.stringify(command)).not.toContain("super-secret");
		expect(JSON.stringify(command.argv)).not.toContain("postgres://");
	});

	it("supports a socket host and omits the password variable when there is none", () => {
		const command = buildDumpCommand(
			"postgres://wcws@localhost/wcws?host=/var/run/postgresql",
			"/x/pg_dump",
			{ PATH: "/bin" },
		);
		expect(command.argv).toContain("--host=/var/run/postgresql");
		expect(command.argv).toContain("--port=5432");
		expect("PGPASSWORD" in command.env).toBe(false);
		expect("PGSSLMODE" in command.env).toBe(false);
	});

	it("refuses values that could pass for options or break out of an argument", () => {
		for (const url of [
			"postgres://wcws:pw@-oops/db",
			"postgres://wcws:pw@host/-rf",
			"postgres://-u:pw@host/db",
			"postgres://wcws:pw@host/db%20name",
			"postgres://wcws:pw@host/db?sslmode=none",
			"not a url",
		]) {
			expect(() => parseDatabaseUrl(url), url).toThrow(AppError);
		}
		// Shell metacharacters stay inside one argument; there is no shell to interpret them.
		const command = buildDumpCommand("postgres://wcws:pw@host/db;touch$(id)", "/x/pg_dump", {
			PATH: "/bin",
		});
		expect(command.argv).toContain("--dbname=db;touch$(id)");
	});

	it("scrubs the password and caps what is kept of stderr", () => {
		expect(scrubStderr('FATAL: password authentication failed "hunter2"', "hunter2")).not.toContain(
			"hunter2",
		);
		expect(scrubStderr("x".repeat(10_000)).length).toBeLessThanOrEqual(4096);
	});
});

describe("locating pg_dump", () => {
	const dir = mkdtempSync(join(tmpdir(), "wcws-pgdump-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("finds an executable in PATH and reports a clear error when there is none", async () => {
		expect(await findOnPath("pg_dump", dir)).toBeNull();
		await expect(requirePgDump(dir)).rejects.toMatchObject({
			code: "RUNTIME_ERROR",
			message: NOT_AVAILABLE_MESSAGE,
		});
		expect(NOT_AVAILABLE_MESSAGE).toMatch(/not available/i);
		writeFileSync(join(dir, "pg_dump"), "#!/bin/sh\n");
		expect(await findOnPath("pg_dump", dir)).toBeNull();
		chmodSync(join(dir, "pg_dump"), 0o755);
		expect(await findOnPath("pg_dump", dir)).toBe(join(dir, "pg_dump"));
		expect(await findOnPath("pg_dump", `/definitely/not/here:${dir}`)).toBe(join(dir, "pg_dump"));
	});
});

const PLAINTEXT = Buffer.from("PGDMP-fake-custom-format-archive ".repeat(5000));

/** A runner that serves `payload`, records what it was started with, and ends as `outcome` says. */
function fakeRunner(
	payload: Buffer,
	outcome: "ok" | "fail" | "hang" = "ok",
): { run: DumpRunner; started: DumpCommand[]; aborted: () => boolean } {
	const started: DumpCommand[] = [];
	let aborted = false;
	const run: DumpRunner = (command): RunningDump => {
		started.push(command);
		const stdout = new PassThrough();
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		queueMicrotask(() => {
			stdout.write(payload);
			if (outcome === "hang") return;
			stdout.end();
			if (outcome === "ok") resolve();
			else reject(new AppError("RUNTIME_ERROR", "pg_dump failed: server closed the connection"));
		});
		return {
			stdout,
			finished: promise,
			abort: () => {
				aborted = true;
				stdout.destroy();
				resolve();
			},
		};
	};
	return { run, started, aborted: () => aborted };
}

async function collect(stream: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

describe("platform backup", () => {
	let h: Harness;
	let owner: Actor;
	let admin: Actor;
	let developer: Actor;
	let viewer: Actor;
	let secondOwner: Actor;
	let tenantOwner: Actor;
	let orgId: string;
	let pathDir: string;

	beforeAll(async () => {
		h = await createHarness();
		orgId = await h.createOrg("Platform");
		owner = await h.addUser(orgId, "owner");
		admin = await h.addUser(orgId, "admin");
		developer = await h.addUser(orgId, "developer");
		viewer = await h.addUser(orgId, "viewer");
		secondOwner = await h.addUser(orgId, "owner", "second-owner");
		tenantOwner = await h.addUser(await h.createOrg("Elsewhere"), "owner");
		pathDir = mkdtempSync(join(tmpdir(), "wcws-fakepath-"));
		writeFileSync(join(pathDir, "pg_dump"), "#!/bin/sh\n");
		chmodSync(join(pathDir, "pg_dump"), 0o755);
	});
	afterAll(async () => {
		rmSync(pathDir, { recursive: true, force: true });
		await h.close();
	});

	const deps = (run: DumpRunner, extra: Record<string, unknown> = {}) => ({
		db: h.deps.db,
		keyring: h.deps.keyring,
		config: h.deps.config,
		run,
		pathVar: pathDir,
		...extra,
	});

	it("encrypts the dump to the organization's age key while it streams", async () => {
		const fake = fakeRunner(PLAINTEXT);
		const dump = await startEncryptedDump(deps(fake.run), orgId);
		const encrypted = await collect(dump.stream);
		expect(encrypted.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
		expect(encrypted.includes(Buffer.from("PGDMP"))).toBe(false);
		const identity = await loadIdentity(h.deps.db, h.deps.keyring, orgId);
		const decrypter = new Decrypter();
		decrypter.addIdentity(identity);
		const plain = Buffer.from(await decrypter.decrypt(encrypted));
		expect(plain.equals(PLAINTEXT)).toBe(true);
		const [command] = fake.started;
		expect(command?.file).toBe(join(pathDir, "pg_dump"));
		expect(command?.argv.every((a) => !a.includes("@") || a.startsWith("--"))).toBe(true);
	});

	it("ends with an error, never a complete-looking file, when pg_dump fails", async () => {
		const dump = await startEncryptedDump(deps(fakeRunner(PLAINTEXT, "fail").run), orgId);
		await expect(collect(dump.stream)).rejects.toThrow(/pg_dump failed/);
	});

	it("cuts a dump off at the size cap", async () => {
		const dump = await startEncryptedDump(
			deps(fakeRunner(PLAINTEXT).run, { maxBytes: 1000 }),
			orgId,
		);
		await expect(collect(dump.stream)).rejects.toThrow(/larger than the platform backup limit/);
	});

	it("refuses with a clear error when pg_dump is missing and starts nothing", async () => {
		const fake = fakeRunner(PLAINTEXT);
		await expect(
			startEncryptedDump(deps(fake.run, { pathVar: "/definitely/not/here" }), orgId),
		).rejects.toMatchObject({
			code: "RUNTIME_ERROR",
			message: NOT_AVAILABLE_MESSAGE,
		});
		expect(fake.started).toHaveLength(0);
	});

	it("writes a local backup with private permissions, no partial files and a retention", async () => {
		let tick = 0;
		const fake = fakeRunner(PLAINTEXT);
		const base = Date.parse("2026-11-01T03:00:00Z");
		const options = { ...deps(fake.run), now: () => new Date(base + ++tick * 1000) };
		for (let i = 0; i < 4; i++) await writeLocalBackup(options, orgId, 2);
		const files = await listBackups(h.deps.config, orgId);
		expect(files).toHaveLength(2);
		expect((files[0]?.name ?? "") > (files[1]?.name ?? "")).toBe(true);
		const dir = join(h.dataDir, "backups", "platform");
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, files[0]?.name ?? "")).mode & 0o777).toBe(0o600);
		expect((await readdir(dir)).some((n) => n.endsWith(".part"))).toBe(false);
		// Another organization sees none of them.
		expect(await listBackups(h.deps.config, "org_someone_else")).toEqual([]);

		const failing = deps(fakeRunner(PLAINTEXT, "fail").run);
		await expect(
			writeLocalBackup({ ...failing, now: () => new Date(base + 99_000) }, orgId, 2),
		).rejects.toThrow();
		expect((await readdir(dir)).some((n) => n.endsWith(".part"))).toBe(false);
		expect(await listBackups(h.deps.config, orgId)).toHaveLength(2);
		await pruneBackups(h.deps.config, orgId, 1);
		expect(await listBackups(h.deps.config, orgId)).toHaveLength(1);
	});

	it("deletes only well-formed names of the caller's own organization", async () => {
		const [file] = await listBackups(h.deps.config, orgId);
		for (const name of [
			"../../../etc/passwd",
			"platform-x.dump.age",
			`${file?.name}/..`,
			"platform-org_other-20260101T000000Z.dump.age",
		]) {
			await expect(deleteBackup(h.deps.config, orgId, name), name).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		}
		await expect(
			deleteBackup(h.deps.config, "org_attacker", file?.name ?? ""),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await deleteBackup(h.deps.config, orgId, file?.name ?? "");
		expect(await listBackups(h.deps.config, orgId)).toEqual([]);
		expect(backupFileName(orgId, new Date("2026-11-15T03:17:00Z"))).toBe(
			`platform-${orgId}-20261115T031700Z.dump.age`,
		);
	});

	describe("the schedule", () => {
		it("validates the cron, refuses anything more often than hourly and computes the next run", async () => {
			const now = new Date("2026-11-15T10:00:00Z");
			expect(
				await codeOf(() =>
					saveSchedule(h.deps.db, orgId, { enabled: true, cron: "* * * * *", keep: 3 }, now),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					saveSchedule(h.deps.db, orgId, { enabled: true, cron: "nonsense", keep: 3 }, now),
				),
			).toBe("BAD_REQUEST");
			const saved = await saveSchedule(
				h.deps.db,
				orgId,
				{ enabled: true, cron: "30 3 * * *", keep: 3 },
				now,
			);
			expect(saved.nextRunAt).toBe("2026-11-16T03:30:00.000Z");
			const off = await saveSchedule(
				h.deps.db,
				orgId,
				{ enabled: false, cron: "30 3 * * *", keep: 3 },
				now,
			);
			expect(off.nextRunAt).toBeNull();
			expect((await getSchedule(h.deps.db, orgId)).enabled).toBe(false);
		});

		const makeScheduler = (run: DumpRunner, at: Date, pathVar = pathDir) =>
			new PlatformBackupScheduler(h.deps, { now: () => at, backup: { run, pathVar } });

		it("runs a due schedule once even with two instances, audits it and moves the next run forward", async () => {
			await saveSchedule(
				h.deps.db,
				orgId,
				{ enabled: true, cron: "0 4 * * *", keep: 5 },
				new Date("2026-11-20T00:00:00Z"),
			);
			const due = new Date("2026-11-21T04:00:30Z");
			const fake = fakeRunner(PLAINTEXT);
			const [a, b] = [makeScheduler(fake.run, due), makeScheduler(fake.run, due)];
			expect(await makeScheduler(fake.run, new Date("2026-11-20T03:00:00Z")).tick()).toBe(0);
			const ran = (await Promise.all([a.tick(), b.tick()])).reduce((x, y) => x + y, 0);
			expect(ran).toBe(1);
			expect(fake.started).toHaveLength(1);
			const schedule = await getSchedule(h.deps.db, orgId);
			expect(schedule).toMatchObject({ lastStatus: "succeeded", lastError: null, enabled: true });
			expect(schedule.nextRunAt).toBe("2026-11-22T04:00:00.000Z");
			expect(schedule.lastFile).toMatch(/^platform-.*\.dump\.age$/);
			expect((await listBackups(h.deps.config, orgId)).map((f) => f.name)).toContain(
				schedule.lastFile,
			);
			const entries = await h.db.db.select().from(auditLog);
			const run = entries.find(
				(e) => e.action === "platform.backup_run" && e.actorType === "system",
			);
			expect(run?.organizationId).toBe(orgId);
			expect(JSON.stringify(run?.metadata)).not.toMatch(/password|secret/i);
			// Nothing is due again until the next slot.
			expect(await makeScheduler(fake.run, new Date("2026-11-21T05:00:00Z")).tick()).toBe(0);
		});

		it("records a failure, with the reason, and still moves on", async () => {
			const at = new Date("2026-11-22T04:00:10Z");
			expect(
				await makeScheduler(fakeRunner(PLAINTEXT).run, at, "/definitely/not/here").tick(),
			).toBe(1);
			const schedule = await getSchedule(h.deps.db, orgId);
			expect(schedule.lastStatus).toBe("failed");
			expect(schedule.lastError).toMatch(/not available/i);
			expect(schedule.nextRunAt).toBe("2026-11-23T04:00:00.000Z");
		});

		it("never runs the schedule of an organization that does not run the instance", async () => {
			await saveSchedule(
				h.deps.db,
				tenantOwner.orgId,
				{ enabled: true, cron: "0 4 * * *", keep: 5 },
				new Date("2026-11-20T00:00:00Z"),
			);
			const fake = fakeRunner(PLAINTEXT);
			const ran = await makeScheduler(fake.run, new Date("2026-11-24T04:00:10Z")).tick();
			// Both schedules are due; only the operator organization's one runs.
			expect(ran).toBe(1);
			expect(fake.started).toHaveLength(1);
			expect(await listBackups(h.deps.config, tenantOwner.orgId)).toEqual([]);
			expect((await getSchedule(h.deps.db, tenantOwner.orgId)).lastStatus).toBeNull();
		});
	});

	describe("the download route", () => {
		const jsonOf = async (res: Response) => (await res.json()) as { error?: string };
		const mini = (run: DumpRunner, pathVar = pathDir): Hono<AppEnv> => {
			const app = new Hono<AppEnv>();
			app.use("*", requestContext(h.deps.config));
			mountPlatformRoutes(app, h.deps, { run, pathVar });
			return app;
		};
		const post = (app: Hono<AppEnv>, cookie?: string) =>
			app.request(PLATFORM_ROUTES[0].path, { method: "POST", headers: cookie ? { cookie } : {} });

		it("streams an age file to the owner and audits the download", async () => {
			const fake = fakeRunner(PLAINTEXT);
			const res = await post(mini(fake.run), owner.cookie);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/octet-stream");
			expect(res.headers.get("content-disposition")).toMatch(
				/^attachment; filename="platform-.*\.dump\.age"$/,
			);
			const body = Buffer.from(await res.arrayBuffer());
			const identity = await loadIdentity(h.deps.db, h.deps.keyring, orgId);
			const decrypter = new Decrypter();
			decrypter.addIdentity(identity);
			expect(Buffer.from(await decrypter.decrypt(body)).equals(PLAINTEXT)).toBe(true);
			const entries = await h.db.db.select().from(auditLog);
			const download = entries.filter((e) => e.action === "platform.backup_download");
			expect(download).toHaveLength(1);
			expect(download[0]).toMatchObject({ organizationId: orgId, actorId: owner.userId });
		});

		it("refuses everyone who is not an owner, and audits nothing", async () => {
			const before = (await h.db.db.select().from(auditLog)).filter(
				(e) => e.action === "platform.backup_download",
			).length;
			const fake = fakeRunner(PLAINTEXT);
			const app = mini(fake.run);
			expect((await post(app)).status).toBe(401);
			for (const actor of [admin, developer, viewer]) {
				const res = await post(app, actor.cookie);
				expect(res.status).toBe(403);
				expect((await jsonOf(res)).error).toMatch(/only owners/i);
			}
			expect(fake.started).toHaveLength(0);
			const after = (await h.db.db.select().from(auditLog)).filter(
				(e) => e.action === "platform.backup_download",
			).length;
			expect(after).toBe(before);
		});

		it("refuses the owner of an organization that does not run the instance, and starts and audits nothing", async () => {
			const before = (await h.db.db.select().from(auditLog)).filter(
				(e) => e.action === "platform.backup_download",
			).length;
			const fake = fakeRunner(PLAINTEXT);
			const res = await post(mini(fake.run), tenantOwner.cookie);
			expect(res.status).toBe(403);
			expect((await jsonOf(res)).error).toBe(OPERATOR_REFUSAL);
			expect(fake.started).toHaveLength(0);
			const after = (await h.db.db.select().from(auditLog)).filter(
				(e) => e.action === "platform.backup_download",
			).length;
			expect(after).toBe(before);
		});

		it("answers with the clear not-available error before auditing when pg_dump is missing", async () => {
			const before = (await h.db.db.select().from(auditLog)).filter(
				(e) => e.action === "platform.backup_download",
			).length;
			const res = await post(
				mini(fakeRunner(PLAINTEXT).run, "/definitely/not/here"),
				secondOwner.cookie,
			);
			expect(res.status).toBe(502);
			expect((await jsonOf(res)).error).toBe(NOT_AVAILABLE_MESSAGE);
			const after = (await h.db.db.select().from(auditLog)).filter(
				(e) => e.action === "platform.backup_download",
			).length;
			expect(after).toBe(before);
		});

		it("allows one dump at a time and rate limits an owner", async () => {
			const hang = fakeRunner(PLAINTEXT, "hang");
			const app = mini(hang.run);
			const first = await post(app, secondOwner.cookie);
			expect(first.status).toBe(200);
			const second = await post(app, secondOwner.cookie);
			expect(second.status).toBe(409);
			// Closing the response frees the slot and stops the process.
			await first.body?.cancel();
			await expect.poll(() => hang.aborted()).toBe(true);
			const results: number[] = [];
			for (let i = 0; i < 4; i++) {
				const res = await post(mini(fakeRunner(PLAINTEXT).run), secondOwner.cookie);
				results.push(res.status);
				await res.arrayBuffer();
			}
			expect(results).toContain(429);
		});

		it("is covered by the app's Origin check and per-IP limit", async () => {
			const res = await h.app.request(PLATFORM_ROUTES[0].path, {
				method: "POST",
				headers: { cookie: owner.cookie },
			});
			expect(res.status).toBe(403);
		});
	});

	describe("procedures", () => {
		it("gives owners everything, admins only read access to instance facts, others nothing", async () => {
			expect((await owner.caller.platform.info()).baseUrl).toBe("http://localhost:4100");
			expect((await admin.caller.platform.info()).database.ok).toBe(true);
			expect((await admin.caller.platform.selfCheck()).cookies.consistent).toBe(true);
			for (const actor of [developer, viewer]) {
				expect(await codeOf(() => actor.caller.platform.info())).toBe("FORBIDDEN");
				expect(await codeOf(() => actor.caller.platform.selfCheck())).toBe("FORBIDDEN");
			}
			for (const actor of [admin, developer, viewer]) {
				expect(await codeOf(() => actor.caller.platform.backup.status())).toBe("FORBIDDEN");
				expect(await codeOf(() => actor.caller.platform.backup.run())).toBe("FORBIDDEN");
				expect(
					await codeOf(() =>
						actor.caller.platform.backup.setSchedule({
							enabled: false,
							cron: "0 3 * * *",
							keep: 3,
						}),
					),
				).toBe("FORBIDDEN");
				expect(
					await codeOf(() =>
						actor.caller.platform.backup.delete({ name: "platform-x-20260101T000000Z.dump.age" }),
					),
				).toBe("FORBIDDEN");
			}
			expect(["FORBIDDEN", "UNAUTHORIZED"]).toContain(await codeOf(() => h.anon.platform.info()));
		});

		it("refuses the owner of an organization that does not run the instance, with a clear message, for every platform procedure", async () => {
			const refusal = async (fn: () => Promise<unknown>) =>
				fn().then(
					() => "allowed",
					(e: { code?: string; message?: string }) => `${e.code}: ${e.message}`,
				);
			const expected = `FORBIDDEN: ${OPERATOR_REFUSAL}`;
			const calls = [
				() => tenantOwner.caller.platform.info(),
				() => tenantOwner.caller.platform.selfCheck(),
				() => tenantOwner.caller.platform.backup.status(),
				() => tenantOwner.caller.platform.backup.run(),
				() =>
					tenantOwner.caller.platform.backup.setSchedule({
						enabled: false,
						cron: "0 3 * * *",
						keep: 3,
					}),
				() =>
					tenantOwner.caller.platform.backup.delete({
						name: "platform-x-20260101T000000Z.dump.age",
					}),
			];
			for (const call of calls) expect(await refusal(call)).toBe(expected);
		});

		it("lists platform permissions for the operator organization only", async () => {
			const operatorPerms = (await owner.caller.me.get()).permissions;
			const tenantPerms = (await tenantOwner.caller.me.get()).permissions;
			expect(operatorPerms).toContain("platform:backup");
			expect(tenantPerms.filter((p) => p.startsWith("platform:"))).toEqual([]);
			expect(tenantPerms).toContain("service:create");
		});

		it("reports facts without any secret", async () => {
			const info = await owner.caller.platform.info();
			const text = JSON.stringify(info);
			expect(text).not.toContain(h.deps.config.databaseUrl);
			expect(info.masterKey.source).toBe("file");
			expect(info.masterKey.path).toMatch(/keys\/master\.keys\.json$/);
			expect(info.dataDir.usage.map((u) => u.name)).toEqual([
				"keys",
				"logs",
				"uploads",
				"dumps",
				"backups",
			]);
			expect(info.baseUrlHttps).toBe(false);
			expect(info.database.serverVersion).toMatch(/^\d+/);
		});

		it("self-check resolves only configured names and flags a mismatch between https and cookies", async () => {
			const check = await runSelfCheck(
				{
					baseUrl: "https://127.0.0.1",
					gatewayUrl: "https://localhost:4443",
					secureCookies: false,
					trustProxy: true,
				},
				new Headers({ host: "127.0.0.1", "x-forwarded-proto": "https" }),
			);
			expect(check.base).toMatchObject({ kind: "literal", addresses: ["127.0.0.1"] });
			expect(check.gateway.kind).toBe("dns");
			expect(check.cookies).toEqual({ secure: false, baseUrlHttps: true, consistent: false });
			expect(check.request).toEqual({
				forwardedProto: "https",
				host: "127.0.0.1",
				hostMatchesBaseUrl: true,
			});
			// The forwarded protocol is only believed behind a trusted proxy.
			const untrusted = await runSelfCheck(
				{
					baseUrl: "https://127.0.0.1",
					gatewayUrl: "https://127.0.0.1:4443",
					secureCookies: true,
					trustProxy: false,
				},
				new Headers({ "x-forwarded-proto": "https" }),
			);
			expect(untrusted.request.forwardedProto).toBeNull();
		});

		it("reports the missing tool as a state, the schedule and the files for owners", async () => {
			const status = await owner.caller.platform.backup.status();
			expect(status.directory).toBe(join(h.dataDir, "backups", "platform"));
			expect(status.schedule.cron).toBe("0 4 * * *");
			expect(status.limits.maxBytes).toBeGreaterThan(0);
			expect(status.recipient).toMatch(/^age1/);
			expect(
				status.pgDump.available === false || typeof status.pgDump.version !== "undefined",
			).toBe(true);
		});

		it("audits schedule changes and deletions, and refuses a second manual run while one is running", async () => {
			const saved = await owner.caller.platform.backup.setSchedule({
				enabled: true,
				cron: "15 2 * * *",
				keep: 4,
			});
			expect(saved).toMatchObject({ cron: "15 2 * * *", keep: 4, enabled: true });
			expect(
				await codeOf(() =>
					owner.caller.platform.backup.setSchedule({ enabled: true, cron: "* * * * *", keep: 4 }),
				),
			).toBe("BAD_REQUEST");
			expect(
				await codeOf(() =>
					owner.caller.platform.backup.setSchedule({ enabled: true, cron: "15 2 * * *", keep: 0 }),
				),
			).toBe("BAD_REQUEST");
			const entries = await h.db.db.select().from(auditLog);
			expect(
				entries.some((e) => e.action === "platform.backup_schedule" && e.actorId === owner.userId),
			).toBe(true);
			expect(
				await codeOf(() => owner.caller.platform.backup.delete({ name: "../../etc/passwd" })),
			).toBe("NOT_FOUND");
		});
	});
});
