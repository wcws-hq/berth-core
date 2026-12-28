import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";
import { importCompatibility, OpSchema } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	buildVerification,
	cleanVersion,
	parseBackup,
	parseDetect,
	parseInfo,
} from "./import-results";
import {
	type ImportEndpoint,
	planDetect,
	planDumpCheck,
	planPhase,
	planProbe,
	SAFETY_BACKUP_FILE,
} from "./import-scripts";
import { assertSourceAllowed, resolveSource } from "./import-source";

const SECRET = "s3cr3t-Pa$$w0rd/with+chars";

const endpoint = (over: Partial<ImportEndpoint> = {}): ImportEndpoint => ({
	host: "old-db.example.com",
	port: 5432,
	username: "olduser",
	password: SECRET,
	database: "shop",
	tls: "default",
	authSource: null,
	...over,
});
const target = endpoint({
	host: "db",
	username: "app",
	password: "targetpw123456",
	database: "shop",
});

describe("compatibility", () => {
	it("allows only the same family", () => {
		expect(
			importCompatibility(
				{ engine: "postgres", version: "15.4" },
				{ engine: "postgres", version: "17" },
			).ok,
		).toBe(true);
		for (const [s, t] of [
			["postgres", "mysql"],
			["mongo", "redis"],
			["redis", "postgres"],
			["mysql", "mongo"],
		] as const) {
			expect(
				importCompatibility({ engine: s, version: "1" }, { engine: t, version: "1" }).ok,
				`${s}->${t}`,
			).toBe(false);
		}
	});
	it("allows mysql and mariadb both ways with a warning", () => {
		for (const [s, t] of [
			["mysql", "mariadb"],
			["mariadb", "mysql"],
		] as const) {
			const r = importCompatibility(
				{ engine: s, version: "8.0.36" },
				{ engine: t, version: "11.4" },
			);
			expect(r.ok).toBe(true);
			if (r.ok) expect(r.warnings.length).toBeGreaterThan(0);
		}
	});
	it("refuses a newer postgres major and only warns for the others", () => {
		const pg = importCompatibility(
			{ engine: "postgres", version: "18.1" },
			{ engine: "postgres", version: "17" },
		);
		expect(pg.ok).toBe(false);
		const my = importCompatibility(
			{ engine: "mysql", version: "8.4.1" },
			{ engine: "mysql", version: "8.0" },
		);
		expect(my.ok && my.warnings.length).toBe(1);
		const mongo = importCompatibility(
			{ engine: "mongo", version: "8.0" },
			{ engine: "mongo", version: "7.0" },
		);
		expect(mongo.ok).toBe(true);
	});
});

describe("source parsing and the address guard", () => {
	it("reads the engine from the URL scheme", () => {
		const r = resolveSource({ url: "postgresql://u:p%40ss@10.1.2.3/shop?sslmode=require" });
		expect(r.engineHint).toBe("postgres");
		expect(r.endpoint).toMatchObject({
			host: "10.1.2.3",
			port: 5432,
			password: "p@ss",
			database: "shop",
			tls: "require",
		});
		expect(resolveSource({ url: "mysql://u:p@h/db" }).engineHint).toBe("mysql");
		expect(resolveSource({ url: "mariadb://u:p@h/db" }).engineHint).toBe("mariadb");
		expect(resolveSource({ url: "mongodb://u:p@h/db" }).engineHint).toBe("mongo");
		expect(resolveSource({ url: "rediss://:p@h" }).endpoint).toMatchObject({
			tls: "require",
			database: "0",
			port: 6379,
		});
	});
	it("leaves the engine open in fields mode and refuses unclear input", () => {
		expect(resolveSource({ host: "h", port: 1234, database: "d" }).engineHint).toBeNull();
		expect(() => resolveSource({ url: "mongodb+srv://h/db" })).toThrow(/srv/);
		expect(() => resolveSource({ url: "ftp://h/db" })).toThrow(/not supported/);
		expect(() => resolveSource({ url: "postgres://u:p@h" })).toThrow(/database/);
		expect(() => resolveSource({ host: "h" })).toThrow(/port/);
	});
	it("always refuses cloud metadata and private addresses unless allowed", () => {
		for (const allow of [false, true]) {
			expect(() => assertSourceAllowed("169.254.169.254", allow)).toThrow(/metadata/);
			expect(() => assertSourceAllowed("metadata.google.internal", allow)).toThrow(/metadata/);
			expect(() => assertSourceAllowed("fd00:ec2::254", allow)).toThrow(/metadata/);
		}
		for (const host of ["10.0.0.5", "192.168.1.9", "127.0.0.1", "localhost", "db.internal"]) {
			expect(() => assertSourceAllowed(host, false), host).toThrow(/private network/);
			expect(() => assertSourceAllowed(host, true), host).not.toThrow();
		}
		expect(() => assertSourceAllowed("93.184.216.34", false)).not.toThrow();
	});
});

describe("job plans never put a credential on a command line", () => {
	const engines = [
		["postgres", "17"],
		["mysql", "8.4"],
		["mariadb", "11.8"],
		["mongo", "8.0"],
		["redis", "8.2"],
	] as const;
	it("keeps passwords in the environment only, for every engine and phase", () => {
		for (const [engine, version] of engines) {
			const plans = [
				planProbe(engine, endpoint()),
				...(["backup", "wipe", "import", "verify"] as const).map((p) =>
					planPhase(p, { engine, version, source: endpoint(), target }),
				),
			];
			for (const plan of plans) {
				const argv = JSON.stringify(plan.command);
				expect(argv, engine).not.toContain(SECRET);
				expect(argv, engine).not.toContain("targetpw123456");
				expect(argv, engine).not.toContain(encodeURIComponent(SECRET));
				expect(plan.image).toMatch(/@sha256:[0-9a-f]{64}$/);
			}
			const imp = planPhase("import", { engine, version, source: endpoint(), target });
			expect(Object.values(imp.env).join(" ")).toContain(
				engine === "mongo" ? encodeURIComponent(SECRET) : SECRET,
			);
			expect(imp.secrets).toContain(SECRET);
		}
	});
	it("only the backup phase gets a work volume, and its file name is known", () => {
		const input = { engine: "postgres", version: "17", source: endpoint(), target } as const;
		expect(planPhase("backup", input).workVolume).toBe(true);
		for (const p of ["wipe", "import", "verify"] as const)
			expect(planPhase(p, input).workVolume).toBe(false);
		expect(planPhase("backup", input).command.join(" ")).toContain(SAFETY_BACKUP_FILE.postgres);
	});
	it("builds ops the node schema accepts", () => {
		const plan = planPhase("import", {
			engine: "mysql",
			version: "8.4",
			source: endpoint(),
			target,
		});
		const ref = {
			workloadId: "svc_1",
			orgSlug: "o",
			projectSlug: "p",
			environmentSlug: "e",
			name: "db",
		};
		const op = {
			kind: "job.import",
			jobId: "dbi_x-import",
			phase: "import",
			ref,
			image: plan.image,
			command: plan.command,
			env: plan.env,
			source: { host: "old-db.example.com", allowPrivate: false },
			workVolume: false,
			memoryMiB: plan.memoryMiB,
			timeoutSec: 3600,
		};
		expect(OpSchema.safeParse(op).success).toBe(true);
		expect(OpSchema.safeParse({ ...op, image: "mysql:8" }).success).toBe(false);
		expect(OpSchema.safeParse({ ...op, jobId: "a/b" }).success).toBe(false);
	});
	it("an import from a dump file carries no source at all, only the target", () => {
		const cases = [
			["postgres", "17", "pg-custom"],
			["postgres", "17", "sql-gz"],
			["mysql", "8.4", "sql"],
			["mariadb", "11.4", "sql-gz"],
			["mongo", "8.0", "mongo-archive-gz"],
		] as const;
		for (const [engine, version, format] of cases) {
			const check = planDumpCheck({ engine, version, format });
			expect(check.env, engine).toEqual({});
			expect(check.command.join(" "), engine).toContain("/dump/dump");
			for (const p of ["backup", "wipe", "import", "verify"] as const) {
				const plan = planPhase(p, { engine, version, source: { dump: format }, target });
				expect(
					Object.keys(plan.env).filter((k) => k.startsWith("SRC_")),
					`${engine} ${p}`,
				).toEqual([]);
				expect(plan.command.join(" "), `${engine} ${p}`).not.toContain(target.password);
			}
			const load = planPhase("import", { engine, version, source: { dump: format }, target });
			expect(load.command.join(" "), engine).toContain("/dump/dump");
			expect(load.image, engine).toBe(check.image);
		}
	});
});

describe("the bash scripts, run against stub tools", () => {
	it("a failing dump side fails the whole pipeline (pipefail)", () => {
		const plan = planPhase("import", {
			engine: "postgres",
			version: "17",
			source: endpoint(),
			target,
		});
		const script = plan.command[2] ?? "";
		const run = (dump: string, psql: string) =>
			spawnSync("bash", ["-c", `pg_dump() { ${dump}; }; psql() { ${psql}; }; ${script}`], {
				env: { ...process.env, ...plan.env },
				encoding: "utf8",
			});
		expect(run("echo SELECT 1", "cat >/dev/null").status).toBe(0);
		expect(run("echo boom >&2; return 3", "cat >/dev/null").status).not.toBe(0);
		expect(run("echo SELECT 1", "cat >/dev/null; return 4").status).not.toBe(0);
	});

	it("a dump that cannot be unpacked fails the load instead of loading half of it", () => {
		const plan = planPhase("import", {
			engine: "postgres",
			version: "17",
			source: { dump: "sql-gz" },
			target,
		});
		const run = (gzip: string) =>
			spawnSync(
				"bash",
				["-c", `gzip() { ${gzip}; }; psql() { cat >/dev/null; }; ${plan.command[2] ?? ""}`],
				{ env: { ...process.env, ...plan.env }, encoding: "utf8" },
			);
		expect(run("echo SELECT 1").status).toBe(0);
		expect(run("echo SELECT 1; return 1").status).not.toBe(0);
	});

	it("quotes MySQL identifiers instead of handing them to the shell", () => {
		// The stub prints its arguments, so the SQL the real client would get is visible.
		const run = (phase: "wipe" | "verify", stub: string) => {
			const plan = planPhase(phase, {
				engine: "mysql",
				version: "8.4",
				source: { dump: "sql" },
				target,
			});
			return spawnSync("bash", ["-c", `mysql() { ${stub}; }; ${plan.command[2] ?? ""}`], {
				env: { ...process.env, ...plan.env },
				encoding: "utf8",
			});
		};
		const wipe = run("wipe", `printf '%s\\n' "$@"`);
		expect(wipe.stderr).toBe("");
		expect(wipe.status).toBe(0);
		expect(wipe.stdout).toContain("DROP DATABASE IF EXISTS `shop`; CREATE DATABASE `shop`");
		// One table named "orders": its rows are counted under that name, quoted.
		const verify = run(
			"verify",
			`case "$*" in *"FROM \\\`orders\\\`"*) echo 7;; *table_name*) echo orders;; *) echo 1;; esac`,
		);
		expect(verify.stderr).toBe("");
		expect(verify.stdout).toContain("@berth count\tdst\torders\t7");
	});

	it("lets the MySQL client log in to a target nothing has logged in to yet", () => {
		const env = (engine: "mysql" | "mariadb", version: string) =>
			planPhase("import", { engine, version, source: { dump: "sql" }, target }).env;
		expect(env("mysql", "8.4").DST_TLS_ARGS).toContain("--get-server-public-key");
		expect(env("mariadb", "11.4").DST_TLS_ARGS).toBe("--skip-ssl");
	});

	// An import that was killed left its session in the target, with its transaction open, and the next import waited
	// on it for as long as it was allowed to run. The target is asked to give up on a silent connection. The old
	// server is not: a connection pooler in front of it may refuse the option.
	it("asks the target, and only the target, to give up on the session of a job that has vanished", () => {
		const run = (plan: { command: string[]; env: Record<string, string> }, stubs: string) =>
			spawnSync("bash", ["-c", `${stubs}; ${plan.command[2] ?? ""}`], {
				env: { ...process.env, ...plan.env },
				encoding: "utf8",
			});
		const pg = run(
			planPhase("import", { engine: "postgres", version: "17", source: endpoint(), target }),
			`pg_dump() { echo "old:\${PGOPTIONS:-nothing}" >&2; }; psql() { cat >/dev/null; echo "target:$PGOPTIONS" >&2; }`,
		);
		expect(pg.status).toBe(0);
		expect(pg.stderr).toContain("old:nothing");
		expect(pg.stderr).toMatch(
			/target:.*tcp_keepalives_idle=\d+ .*tcp_keepalives_interval=\d+ .*tcp_keepalives_count=\d+/,
		);

		for (const [engine, version, dump] of [
			["mysql", "8.4", "mysqldump"],
			["mariadb", "11.4", "mariadb-dump"],
		] as const) {
			const my = run(
				planPhase("import", { engine, version, source: endpoint({ port: 3306 }), target }),
				`${dump}() { echo "old:$*" >&2; }; ${engine}() { cat >/dev/null; echo "target:$*" >&2; }`,
			);
			expect(my.status, engine).toBe(0);
			expect(my.stderr, engine).toMatch(/target:.*--init-command=SET SESSION wait_timeout=\d+/);
			expect(my.stderr, engine).not.toMatch(/old:.*wait_timeout/);
		}
	});
});

const execFileAsync = promisify(execFile);

describe("node programs", () => {
	it("the detect program names a server by its first bytes", async () => {
		const server = createServer((s) => {
			s.write(
				Buffer.concat([Buffer.from([0, 0, 0, 0, 0x0a]), Buffer.from("11.4.2-MariaDB-log\0")]),
			);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const plan = planDetect({ host: "127.0.0.1", port });
		const { stdout } = await execFileAsync(process.execPath, plan.command.slice(1), {
			env: { ...process.env, ...plan.env },
		});
		server.close();
		const lines = stdout
			.trim()
			.split("\n")
			.map((l) => l.replace(/^@berth /, ""));
		expect(parseDetect(lines)).toBe("mariadb");
	});
});

describe("results", () => {
	it("parses info, detect and backup lines and ignores junk", () => {
		expect(parseInfo(["junk", "info\tpostgres\t16.2\t1048576\t12"])).toEqual({
			engine: "postgres",
			version: "16.2",
			sizeBytes: 1048576,
			objects: 12,
		});
		expect(parseInfo(["info\tfoo\t1\t1\t1"])).toBeNull();
		expect(parseDetect(["detect\tredis\t"])).toBe("redis");
		expect(parseBackup(["backup\t/work/x.dump\t100"])).toEqual({
			path: "/work/x.dump",
			sizeBytes: 100,
		});
		expect(parseBackup(["backup\t/work/x.dump\t0"])).toBeNull();
		expect(cleanVersion("11.4.2-MariaDB-log")).toBe("11.4.2");
	});
	it("flags mismatching, missing and extra tables", () => {
		const v = buildVerification("postgres", [
			"objects\tsrc\t3",
			"objects\tdst\t3",
			"count\tsrc\tpublic.a\t10",
			"count\tdst\tpublic.a\t10",
			"count\tsrc\tpublic.b\t5",
			"count\tdst\tpublic.b\t4",
			"count\tsrc\tpublic.c\t1",
			"count\tdst\tpublic.d\t1",
		]);
		expect(v?.ok).toBe(false);
		expect(v?.rows.map((r) => [r.name, r.ok])).toEqual([
			["public.a", true],
			["public.b", false],
			["public.c", false],
			["public.d", false],
		]);
		const clean = buildVerification("redis", [
			"objects\tsrc\t7",
			"objects\tdst\t7",
			"count\tsrc\tkeys\t7",
			"count\tdst\tkeys\t7",
		]);
		expect(clean).toMatchObject({ ok: true, objectLabel: "keys" });
		expect(buildVerification("postgres", ["objects\tsrc\t1"])).toBeNull();
	});
});
