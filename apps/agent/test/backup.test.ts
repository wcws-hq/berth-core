import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, type Op } from "@wcws/shared";
import { Decrypter, generateIdentity, identityToRecipient } from "age-encryption";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type BackupDeps,
	deleteBackup,
	objectKeyFor,
	probeDestination,
	runBackup,
	runRestore,
} from "../src/backup";
import { dumpPlan, restorePlan } from "../src/backup/engines";
import { assertSafeRelativePath } from "../src/backup/storage";
import { wireDatabase } from "./helpers/db-fakes";
import { FakeRuntime } from "./helpers/fake-runtime";
import { FakeS3 } from "./helpers/fake-s3";
import { ref, waitUntil } from "./helpers/fixtures";

type RunOp = Extract<Op, { kind: "backup.run" }>;
type RestoreOp = Extract<Op, { kind: "backup.restore" }>;
type DeleteOp = Extract<Op, { kind: "backup.delete" }>;
type ProbeOp = Extract<Op, { kind: "backup.probe" }>;
type Db = RunOp["db"];

const PG: Db = {
	engine: "postgres",
	databaseName: "shop",
	username: "shop_user",
	password: "pg-secret-pw",
};
const NOW = Date.UTC(2026, 10, 14, 9, 30, 15);

let dataDir: string;
let runtime: FakeRuntime;
let identity: string;
let recipient: string;
const controller = new AbortController();

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-backup-"));
	runtime = new FakeRuntime();
	identity = await generateIdentity();
	recipient = await identityToRecipient(identity);
});

afterEach(async () => {
	await rm(dataDir, { recursive: true, force: true });
});

const deps = (signal: AbortSignal = controller.signal): BackupDeps => ({
	runtime,
	dataDir,
	clock: { now: () => NOW },
	signal,
});

function backupOp(overrides: Partial<RunOp> = {}): RunOp {
	return {
		kind: "backup.run",
		backupRunId: "brn_001",
		ref: ref("db"),
		db: PG,
		destination: { type: "local", path: "nightly" },
		ageRecipient: recipient,
		...overrides,
	};
}

function restoreOp(objectKey: string, overrides: Partial<RestoreOp> = {}): RestoreOp {
	return {
		kind: "backup.restore",
		backupRunId: "brn_001",
		ref: ref("db"),
		db: PG,
		source: { type: "local", path: "nightly" },
		objectKey,
		ageIdentity: identity,
		...overrides,
	};
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

async function decryptFile(path: string, id = identity): Promise<Buffer> {
	const decrypter = new Decrypter();
	decrypter.addIdentity(id);
	return Buffer.from(await decrypter.decrypt(await readFile(path)));
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(AppError);
	return error as AppError;
}

async function filesUnder(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }).catch(
		() => [],
	)) {
		if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
	}
	return out;
}

describe("local round trip", () => {
	it("encrypts the dump into the destination and restores it byte for byte", async () => {
		const plaintext = randomBytes(3 * 1024 * 1024 + 123);
		const db = wireDatabase(runtime, { dump: plaintext });

		const result = await runBackup(backupOp(), deps());

		expect(result.objectKey).toBe("acme-co/shop/prod/db/20261114T093015Z-brn_001.dump.age");
		const stored = join(dataDir, "backups", "nightly", result.objectKey);
		const ciphertext = await readFile(stored);
		expect(result.sizeBytes).toBe(ciphertext.length);
		expect(result.sha256).toBe(sha256(ciphertext));
		expect(ciphertext.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
		expect(ciphertext.includes(plaintext.subarray(1000, 1100))).toBe(false);
		expect((await stat(stored)).mode & 0o777).toBe(0o600);
		expect((await decryptFile(stored)).equals(plaintext)).toBe(true);
		expect(db.dumps).toHaveLength(1);
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([stored]);

		await runRestore(restoreOp(result.objectKey), deps());
		expect(db.restored).toHaveLength(1);
		expect(db.restored[0]?.equals(plaintext)).toBe(true);
	});

	it("runs the engine tools with credentials in the environment, never in argv", async () => {
		const db = wireDatabase(runtime);
		const { objectKey } = await runBackup(backupOp(), deps());
		await runRestore(restoreOp(objectKey), deps());

		const [dump] = db.dumps;
		const [restore] = db.restores;
		expect(dump?.argv.slice(0, 2)).toEqual(["pg_dump", "-Fc"]);
		expect(dump?.env).toEqual({ PGPASSWORD: PG.password });
		expect(restore?.argv[0]).toBe("pg_restore");
		expect(restore?.env).toEqual({ PGPASSWORD: PG.password });
		for (const record of [dump, restore]) {
			expect(record?.argv.join(" ")).not.toContain(PG.password);
			expect(record?.argv).toContain(`--dbname=${PG.databaseName}`);
			expect(record?.argv).toContain(`--username=${PG.username}`);
		}
	});

	it("restores a dump produced earlier by another run", async () => {
		const first = wireDatabase(runtime, { dump: Buffer.from("first dump") });
		const { objectKey } = await runBackup(backupOp({ backupRunId: "brn_a" }), deps());
		wireDatabase(runtime, { dump: Buffer.from("second dump") });
		await runBackup(backupOp({ backupRunId: "brn_b" }), deps());
		const restoring = wireDatabase(runtime);
		await runRestore(restoreOp(objectKey), deps());
		expect(restoring.restored[0]?.toString()).toBe("first dump");
		expect(first.dumps).toHaveLength(1);
	});

	it("never overwrites an existing backup object", async () => {
		wireDatabase(runtime, { dump: Buffer.from("v1") });
		const { objectKey } = await runBackup(backupOp(), deps());
		const path = join(dataDir, "backups", "nightly", objectKey);
		const before = await readFile(path);
		wireDatabase(runtime, { dump: Buffer.from("v2") });
		expect((await rejection(runBackup(backupOp(), deps()))).code).toBe("CONFLICT");
		expect((await readFile(path)).equals(before)).toBe(true);
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([path]);
	});

	it("handles an empty dump", async () => {
		const db = wireDatabase(runtime, { dump: Buffer.alloc(0) });
		const { objectKey, sizeBytes } = await runBackup(backupOp(), deps());
		expect(sizeBytes).toBeGreaterThan(0);
		await runRestore(restoreOp(objectKey), deps());
		expect(db.restored[0]?.length).toBe(0);
	});
});

describe("failures leave nothing behind", () => {
	it("a dump tool exiting non-zero fails the backup, scrubs stderr and stores nothing", async () => {
		wireDatabase(runtime, {
			dump: randomBytes(200_000),
			dumpExit: 1,
			dumpStderr: "pg_dump: error: connection failed (Bearer abcdefghijklmnop1234)",
		});
		const error = await rejection(runBackup(backupOp(), deps()));
		expect(error.code).toBe("RUNTIME_ERROR");
		expect(error.message).toMatch(/pg_dump exited with code 1: pg_dump: error: connection failed/);
		expect(error.message).not.toContain("abcdefghijklmnop1234");
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([]);
	});

	it("a dump that dies midway is not mistaken for a complete backup", async () => {
		wireDatabase(runtime, {
			dump: randomBytes(500_000),
			dumpFailsAfter: 100_000,
			dumpExit: 2,
			dumpStderr: "killed",
		});
		const error = await rejection(runBackup(backupOp(), deps()));
		expect(error.message).toMatch(/exited with code 2/);
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([]);
	});

	it("an invalid age recipient is refused before anything is stored", async () => {
		wireDatabase(runtime);
		const error = await rejection(runBackup(backupOp({ ageRecipient: "not-a-recipient" }), deps()));
		expect(error.code).toBe("BAD_REQUEST");
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([]);
	});

	it("cancelling mid-dump stops the backup and removes partial files", async () => {
		const db = wireDatabase(runtime, { dump: randomBytes(4 * 1024 * 1024), chunkSize: 16 * 1024 });
		const abort = new AbortController();
		const running = runBackup(backupOp(), deps(abort.signal));
		await waitUntil(() => db.dumps.length === 1, "the dump to start");
		abort.abort();
		await expect(running).rejects.toThrow();
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([]);
	});

	it("restore refuses a wrong identity before the database tool starts", async () => {
		const db = wireDatabase(runtime, { dump: Buffer.from("data") });
		const { objectKey } = await runBackup(backupOp(), deps());
		const error = await rejection(
			runRestore(restoreOp(objectKey, { ageIdentity: await generateIdentity() }), deps()),
		);
		expect(error.code).toBe("BAD_REQUEST");
		expect(error.message).toMatch(/could not be decrypted/);
		expect(db.restores).toHaveLength(0);
	});

	it("restore reports a tampered object even though the tool might have consumed some of it", async () => {
		const db = wireDatabase(runtime, { dump: randomBytes(300_000) });
		const { objectKey } = await runBackup(backupOp(), deps());
		const path = join(dataDir, "backups", "nightly", objectKey);
		const bytes = await readFile(path);
		bytes[bytes.length - 200] = (bytes[bytes.length - 200] ?? 0) ^ 0xff;
		await writeFile(path, bytes);

		const error = await rejection(runRestore(restoreOp(objectKey), deps()));
		expect(error.message).toMatch(/damaged or truncated/);
		expect(db.restores).toHaveLength(1);
	});

	it("restore reports a truncated object even when the tool exits 0", async () => {
		wireDatabase(runtime, { dump: randomBytes(300_000) });
		const { objectKey } = await runBackup(backupOp(), deps());
		const path = join(dataDir, "backups", "nightly", objectKey);
		const bytes = await readFile(path);
		await writeFile(path, bytes.subarray(0, bytes.length - 5000));

		wireDatabase(runtime);
		const error = await rejection(runRestore(restoreOp(objectKey), deps()));
		expect(error.message).toMatch(/damaged or truncated/);
	});

	it("restore surfaces a failing restore tool", async () => {
		wireDatabase(runtime, { dump: Buffer.from("x") });
		const { objectKey } = await runBackup(backupOp(), deps());
		wireDatabase(runtime, {
			restoreExit: 1,
			restoreStderr: 'pg_restore: error: database "shop" does not exist',
		});
		const error = await rejection(runRestore(restoreOp(objectKey), deps()));
		expect(error.code).toBe("RUNTIME_ERROR");
		expect(error.message).toMatch(
			/pg_restore exited with code 1: pg_restore: error: database "shop" does not exist/,
		);
	});

	it("restore of a missing object is NOT_FOUND", async () => {
		wireDatabase(runtime);
		expect(
			(await rejection(runRestore(restoreOp("acme-co/shop/prod/db/nope.dump.age"), deps()))).code,
		).toBe("NOT_FOUND");
		expect(
			(
				await rejection(
					runRestore(
						restoreOp("acme-co/shop/prod/db/nope.dump.age", {
							source: { type: "local", path: "other" },
						}),
						deps(),
					),
				)
			).code,
		).toBe("NOT_FOUND");
	});
});

describe("path traversal protection", () => {
	const unsafe = [
		"../escape",
		"a/../../escape",
		"/etc/passwd",
		"a\\b",
		"a/../..",
		"..",
		"",
		"x\0y",
	];

	it.each(unsafe)("assertSafeRelativePath rejects %j", (path) => {
		expect(() => assertSafeRelativePath(path, "path")).toThrow(AppError);
	});

	it.each(["../../etc", "/tmp/elsewhere", "nightly/../../out", ".."])(
		"refuses a destination path of %j without touching the filesystem",
		async (path) => {
			const db = wireDatabase(runtime);
			const error = await rejection(
				runBackup(backupOp({ destination: { type: "local", path } }), deps()),
			);
			expect(error.code).toBe("BAD_REQUEST");
			expect(await filesUnder(dataDir)).toEqual([]);
			expect(db.restores).toHaveLength(0);
		},
	);

	it.each(["../../../etc/passwd", "/etc/passwd", "a/../../b"])(
		"refuses a restore object key of %j",
		async (objectKey) => {
			const db = wireDatabase(runtime);
			expect((await rejection(runRestore(restoreOp(objectKey), deps()))).code).toBe("BAD_REQUEST");
			expect(db.restores).toHaveLength(0);
		},
	);

	it("refuses a destination that is a symlink out of the backups directory", async () => {
		const outside = await mkdtemp(join(tmpdir(), "wcws-outside-"));
		try {
			await mkdir(join(dataDir, "backups"), { recursive: true });
			await symlink(outside, join(dataDir, "backups", "evil"));
			wireDatabase(runtime);
			const error = await rejection(
				runBackup(backupOp({ destination: { type: "local", path: "evil" } }), deps()),
			);
			expect(error.code).toBe("BAD_REQUEST");
			expect(await filesUnder(outside)).toEqual([]);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("refuses to restore from a symlink that points outside the backups directory", async () => {
		const outside = await mkdtemp(join(tmpdir(), "wcws-outside-"));
		try {
			await writeFile(join(outside, "secret.age"), "not a backup");
			await mkdir(join(dataDir, "backups", "nightly"), { recursive: true });
			await symlink(join(outside, "secret.age"), join(dataDir, "backups", "nightly", "link.age"));
			wireDatabase(runtime);
			expect((await rejection(runRestore(restoreOp("link.age"), deps()))).code).toBe("BAD_REQUEST");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("refuses unsafe backup run ids that would end up in the object key", async () => {
		wireDatabase(runtime);
		for (const backupRunId of ["../x", "a/b", "a b", "x".repeat(65)]) {
			expect((await rejection(runBackup(backupOp({ backupRunId }), deps()))).code).toBe(
				"BAD_REQUEST",
			);
		}
	});
});

describe("engines", () => {
	const db = (engine: Db["engine"], password = "p@ss word"): Db => ({
		engine,
		databaseName: "shop",
		username: "shop_user",
		password,
	});

	it("postgres", () => {
		const dump = dumpPlan(db("postgres"));
		expect(dump).toMatchObject({ extension: "dump", env: { PGPASSWORD: "p@ss word" } });
		expect(dump.argv[0]).toBe("pg_dump");
		expect(dump.argv).toContain("-Fc");
		expect(restorePlan(db("postgres")).argv[0]).toBe("pg_restore");
		expect(restorePlan(db("postgres")).argv).toContain("--single-transaction");
	});

	it.each([
		["mysql", "mysqldump", "mysql"],
		["mariadb", "mariadb-dump", "mariadb"],
	] as const)("%s", (engine, dumpTool, restoreTool) => {
		const dump = dumpPlan(db(engine));
		expect(dump).toMatchObject({ extension: "sql", env: { MYSQL_PWD: "p@ss word" } });
		expect(dump.argv[0]).toBe(dumpTool);
		expect(dump.argv.at(-1)).toBe("shop");
		expect(restorePlan(db(engine)).argv[0]).toBe(restoreTool);
		expect(restorePlan(db(engine)).env).toEqual({ MYSQL_PWD: "p@ss word" });
	});

	it("mongo dump takes its password from stdin config, not argv or env", () => {
		const password = 'we"ird\\pw\nwith newline and ünïcode';
		const dump = dumpPlan(db("mongo", password));
		expect(dump.argv.slice(0, 3)).toEqual(["mongodump", "--archive", "--gzip"]);
		expect(dump.argv).toContain("--config=/dev/stdin");
		expect(dump.argv.join(" ")).not.toContain("we");
		expect(dump.env).toEqual({});
		expect(dump.extension).toBe("archive.gz");
		const yaml = dump.stdin?.toString() ?? "";
		expect(yaml.startsWith("password: ")).toBe(true);
		expect(JSON.parse(yaml.slice("password: ".length))).toBe(password);
	});

	it("mongo restore uses mongorestore with an archive on stdin", () => {
		const restore = restorePlan(db("mongo"));
		expect(restore.argv.slice(0, 3)).toEqual(["mongorestore", "--archive", "--gzip"]);
		expect(restore.argv).toContain("--nsInclude=shop.*");
	});

	it("redis is unsupported with a clear error", async () => {
		expect(() => dumpPlan(db("redis"))).toThrow(/not supported for Redis/);
		expect(() => restorePlan(db("redis"))).toThrow(/not supported for Redis/);
		const fake = wireDatabase(runtime);
		expect((await rejection(runBackup(backupOp({ db: db("redis") }), deps()))).code).toBe(
			"BAD_REQUEST",
		);
		expect(
			(await rejection(runRestore(restoreOp("a/b.age", { db: db("redis") }), deps()))).code,
		).toBe("BAD_REQUEST");
		expect(fake.dumps).toHaveLength(0);
	});

	it.each([
		["databaseName", "shop; drop table users"],
		["databaseName", "-rf"],
		["databaseName", "$(id)"],
		["databaseName", ""],
		["username", "a b"],
		["username", "--password=x"],
	] as const)("refuses an unsafe %s of %j and starts nothing", async (field, value) => {
		const fake = wireDatabase(runtime);
		const bad = { ...PG, [field]: value };
		expect((await rejection(runBackup(backupOp({ db: bad }), deps()))).code).toBe("BAD_REQUEST");
		expect((await rejection(runRestore(restoreOp("a/b.age", { db: bad }), deps()))).code).toBe(
			"BAD_REQUEST",
		);
		expect(fake.dumps).toHaveLength(0);
		expect(fake.restores).toHaveLength(0);
	});

	it("builds object keys from the workload scope and the injected clock", () => {
		expect(objectKeyFor(ref("db"), "brn_9", "sql", NOW)).toBe(
			"acme-co/shop/prod/db/20261114T093015Z-brn_9.sql.age",
		);
	});
});

describe("S3 destination", () => {
	let s3: FakeS3;

	beforeEach(async () => {
		s3 = await FakeS3.start();
	});

	afterEach(async () => {
		await s3.close();
	});

	const destination = (prefix = "backups/prod") =>
		({
			type: "s3",
			endpoint: s3.endpoint,
			region: "us-east-1",
			bucket: "wcws-test",
			prefix,
			accessKeyId: "AKIATESTKEY",
			secretAccessKey: "test-secret-key",
			forcePathStyle: true,
		}) as const;

	it("uploads a large dump as a multipart object and restores it", async () => {
		const plaintext = randomBytes(13 * 1024 * 1024);
		const db = wireDatabase(runtime, { dump: plaintext, chunkSize: 256 * 1024 });

		const result = await runBackup(backupOp({ destination: destination() }), deps());

		const stored = s3.objects.get(`wcws-test/backups/prod/${result.objectKey}`);
		expect(stored).toBeDefined();
		expect(s3.completedMultipart).toBe(1);
		expect(result.sizeBytes).toBe(stored?.length);
		expect(result.sha256).toBe(sha256(stored ?? Buffer.alloc(0)));
		expect(s3.requests.every((r) => r.authorization?.includes("AKIATESTKEY"))).toBe(true);
		expect(JSON.stringify(s3.requests)).not.toContain("test-secret-key");

		await runRestore(restoreOp(result.objectKey, { source: destination() }), deps());
		expect(db.restored[0]?.equals(plaintext)).toBe(true);
	});

	it("stores small dumps with a single PUT and no prefix", async () => {
		wireDatabase(runtime, { dump: Buffer.from("tiny") });
		const result = await runBackup(backupOp({ destination: destination("") }), deps());
		expect(s3.objects.has(`wcws-test/${result.objectKey}`)).toBe(true);
		expect(s3.completedMultipart).toBe(0);
	});

	it("aborts the multipart upload when the dump fails, leaving no object", async () => {
		wireDatabase(runtime, {
			dump: randomBytes(12 * 1024 * 1024),
			dumpFailsAfter: 11 * 1024 * 1024,
			dumpExit: 1,
			dumpStderr: "boom",
			chunkSize: 256 * 1024,
		});
		const error = await rejection(runBackup(backupOp({ destination: destination() }), deps()));
		expect(error.message).toMatch(/exited with code 1: boom/);
		expect(s3.objects.size).toBe(0);
		expect(s3.completedMultipart).toBe(0);
		expect(s3.openUploads).toBe(0);
		expect(s3.aborted.length).toBe(1);
	});

	it("reports a missing object as NOT_FOUND", async () => {
		wireDatabase(runtime);
		expect(
			(
				await rejection(
					runRestore(restoreOp("acme-co/none.age", { source: destination() }), deps()),
				)
			).code,
		).toBe("NOT_FOUND");
	});

	it("refuses an unsafe prefix or object key", async () => {
		wireDatabase(runtime);
		expect(
			(await rejection(runBackup(backupOp({ destination: destination("../x") }), deps()))).code,
		).toBe("BAD_REQUEST");
		expect(
			(await rejection(runRestore(restoreOp("../x.age", { source: destination() }), deps()))).code,
		).toBe("BAD_REQUEST");
	});
});

describe("backup.delete", () => {
	const local = { type: "local", path: "nightly" } as const;
	const deleteOp = (objectKey: string, destination: DeleteOp["destination"] = local): DeleteOp => ({
		kind: "backup.delete",
		destination,
		objectKey,
	});
	const storeDeps = () => ({ dataDir, signal: controller.signal });

	it("removes a stored backup and reports a repeat delete as already gone", async () => {
		wireDatabase(runtime, { dump: Buffer.from("rows") });
		const { objectKey } = await runBackup(backupOp(), deps());

		expect(await deleteBackup(deleteOp(objectKey), storeDeps())).toEqual({ removed: true });
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([]);
		expect(await deleteBackup(deleteOp(objectKey), storeDeps())).toEqual({ removed: false });
	});

	it("only deletes encrypted backup objects, never other files in the destination", async () => {
		await mkdir(join(dataDir, "backups", "nightly"), { recursive: true });
		const note = join(dataDir, "backups", "nightly", "notes.txt");
		await writeFile(note, "keep me");
		expect((await rejection(deleteBackup(deleteOp("notes.txt"), storeDeps()))).code).toBe(
			"BAD_REQUEST",
		);
		expect((await readFile(note)).toString()).toBe("keep me");
	});

	it.each(["../../etc/passwd.age", "/etc/passwd.age", "a/../../b.age", "x\\y.age"])(
		"refuses an object key of %j",
		async (objectKey) => {
			expect((await rejection(deleteBackup(deleteOp(objectKey), storeDeps()))).code).toBe(
				"BAD_REQUEST",
			);
		},
	);

	it("refuses a destination path that escapes the backups directory", async () => {
		const error = await rejection(
			deleteBackup(deleteOp("a.age", { type: "local", path: "../.." }), storeDeps()),
		);
		expect(error.code).toBe("BAD_REQUEST");
	});

	it("refuses to delete through a symlink and leaves the target untouched", async () => {
		const outside = await mkdtemp(join(tmpdir(), "wcws-outside-"));
		try {
			const target = join(outside, "precious.age");
			await writeFile(target, "outside data");
			await mkdir(join(dataDir, "backups", "nightly"), { recursive: true });
			await symlink(target, join(dataDir, "backups", "nightly", "link.age"));
			expect((await rejection(deleteBackup(deleteOp("link.age"), storeDeps()))).code).toBe(
				"BAD_REQUEST",
			);
			expect((await readFile(target)).toString()).toBe("outside data");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("refuses a symlink that stays inside the backups directory too", async () => {
		wireDatabase(runtime);
		const { objectKey } = await runBackup(backupOp(), deps());
		const real = join(dataDir, "backups", "nightly", objectKey);
		const link = join(dataDir, "backups", "nightly", "alias.age");
		await symlink(real, link);
		expect((await rejection(deleteBackup(deleteOp("alias.age"), storeDeps()))).code).toBe(
			"BAD_REQUEST",
		);
		expect((await stat(real)).isFile()).toBe(true);
	});
});

describe("backup.probe", () => {
	const probeOp = (destination: ProbeOp["destination"]): ProbeOp => ({
		kind: "backup.probe",
		destination,
	});
	const storeDeps = () => ({ dataDir, signal: controller.signal });

	it("proves a local destination is writable and leaves nothing behind", async () => {
		const result = await probeDestination(probeOp({ type: "local", path: "nightly" }), storeDeps());
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);
		expect(await filesUnder(join(dataDir, "backups"))).toEqual([]);
	});

	it("refuses a destination that escapes the backups directory without writing anything", async () => {
		const error = await rejection(
			probeDestination(probeOp({ type: "local", path: "../../elsewhere" }), storeDeps()),
		);
		expect(error.code).toBe("BAD_REQUEST");
		expect(await filesUnder(dataDir)).toEqual([]);
	});

	it("fails when the destination cannot be written", async () => {
		const outside = await mkdtemp(join(tmpdir(), "wcws-outside-"));
		try {
			await mkdir(join(dataDir, "backups"), { recursive: true });
			await symlink(outside, join(dataDir, "backups", "evil"));
			const error = await rejection(
				probeDestination(probeOp({ type: "local", path: "evil" }), storeDeps()),
			);
			expect(error.code).toBe("BAD_REQUEST");
			expect(await filesUnder(outside)).toEqual([]);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
});

describe("S3 delete and probe", () => {
	let s3: FakeS3;

	beforeEach(async () => {
		s3 = await FakeS3.start();
	});

	afterEach(async () => {
		await s3.close();
	});

	const destination = {
		type: "s3",
		get endpoint() {
			return s3.endpoint;
		},
		region: "us-east-1",
		bucket: "wcws-test",
		prefix: "backups/prod",
		accessKeyId: "AKIATESTKEY",
		secretAccessKey: "test-secret-key",
		forcePathStyle: true,
	} as const;
	const storeDeps = () => ({ dataDir, signal: controller.signal });

	it("deletes a stored object from the bucket", async () => {
		wireDatabase(runtime, { dump: Buffer.from("rows") });
		const { objectKey } = await runBackup(backupOp({ destination }), deps());
		expect(s3.objects.has(`wcws-test/backups/prod/${objectKey}`)).toBe(true);

		const result = await deleteBackup(
			{ kind: "backup.delete", destination, objectKey },
			storeDeps(),
		);
		expect(result).toEqual({ removed: true });
		expect(s3.objects.size).toBe(0);
	});

	it("writes, reads back and deletes a probe object under the prefix", async () => {
		const result = await probeDestination({ kind: "backup.probe", destination }, storeDeps());
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);
		expect(s3.objects.size).toBe(0);
		const methods = s3.requests.map((r) => r.method);
		expect(methods).toEqual(expect.arrayContaining(["PUT", "GET", "DELETE"]));
		expect(
			s3.requests.every((r) => r.path.startsWith("/wcws-test/backups/prod/.wcws-probe-")),
		).toBe(true);
		expect(JSON.stringify(s3.requests)).not.toContain("test-secret-key");
	});

	it("fails when the endpoint cannot be reached", async () => {
		const dead = { ...destination, endpoint: "http://127.0.0.1:1" };
		await expect(
			probeDestination({ kind: "backup.probe", destination: dead }, storeDeps()),
		).rejects.toThrow(/ECONNREFUSED|connect/i);
	});
});
