import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestDb, postgresAvailable, type TestDb } from "@wcws/db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const available = await postgresAvailable();
const apiRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

type Spawned = {
	child: ChildProcess;
	output(): string;
	exited: Promise<number | null>;
	waitFor(text: string, timeoutMs?: number): Promise<void>;
};

/** Run the real entry point under tsx, with an environment that cannot reach anything of the developer's. */
function spawnApi(env: Record<string, string>): Spawned {
	const child = spawn(process.execPath, ["--import", "tsx", join(apiRoot, "src/main.ts")], {
		cwd: apiRoot,
		env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let text = "";
	const waiters: { text: string; resolve: () => void }[] = [];
	const onData = (chunk: Buffer) => {
		text += chunk.toString("utf8");
		for (const w of waiters) if (text.includes(w.text)) w.resolve();
	};
	child.stdout?.on("data", onData);
	child.stderr?.on("data", onData);
	const exited = new Promise<number | null>((resolve) =>
		child.once("exit", (code) => resolve(code)),
	);
	return {
		child,
		output: () => text,
		exited,
		waitFor: (needle, timeoutMs = 90_000) =>
			new Promise<void>((resolve, reject) => {
				if (text.includes(needle)) return resolve();
				const timer = setTimeout(
					() => reject(new Error(`timed out waiting for "${needle}"; output so far:\n${text}`)),
					timeoutMs,
				);
				waiters.push({
					text: needle,
					resolve: () => {
						clearTimeout(timer);
						resolve();
					},
				});
			}),
	};
}

describe.skipIf(!available)("API process lifecycle (real process, real Postgres)", () => {
	let db: TestDb;
	let children: Spawned[] = [];

	beforeAll(async () => {
		db = await createTestDb();
	});
	afterAll(async () => {
		for (const c of children) c.child.kill("SIGKILL");
		await db.drop();
	});

	function baseEnv(port: number, overrides: Record<string, string> = {}): Record<string, string> {
		const dataDir = mkdtempSync(join(tmpdir(), "wcws-proc-"));
		const web = join(dataDir, "web");
		mkdirSync(web);
		return {
			NODE_ENV: "production",
			DATABASE_URL: db.url,
			WCWS_DATA_DIR: dataDir,
			WCWS_PORT: String(port),
			WCWS_BIND: "127.0.0.1",
			WCWS_BASE_URL: `http://127.0.0.1:${port}`,
			WCWS_GATEWAY_URL: "https://127.0.0.1:4443",
			WCWS_GATEWAY_BIND: "127.0.0.1",
			WCWS_GATEWAY_PORT: "0",
			WCWS_WEB_DIST: web,
			WCWS_SHUTDOWN_TIMEOUT_SEC: "20",
			...overrides,
		};
	}

	it("on SIGTERM drains, stops its parts in order and exits 0 well inside the deadline", async () => {
		const port = await freePort();
		const api = spawnApi(baseEnv(port));
		children.push(api);
		await api.waitFor("api listening");

		const started = Date.now();
		api.child.kill("SIGTERM");
		const code = await api.exited;
		const out = api.output();

		expect(code, out).toBe(0);
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(out).toContain("draining http");
		expect(out).toContain('"msg":"stopped"');
		expect(out).not.toContain("shutdown step failed");
	}, 120_000);

	it("exits 1 with a clear message when Postgres is unreachable, after retrying within the wait window", async () => {
		const port = await freePort();
		const api = spawnApi(
			baseEnv(port, {
				DATABASE_URL: "postgres://wcws:secret-pw@127.0.0.1:1/wcws",
				WCWS_DB_STARTUP_WAIT_SEC: "2",
				WCWS_DB_CONNECT_TIMEOUT_SEC: "1",
			}),
		);
		children.push(api);
		const code = await api.exited;
		const out = api.output();
		expect(code).toBe(1);
		expect(out).toMatch(
			/wcws-api failed to start: cannot reach PostgreSQL at 127\.0\.0\.1:1\/wcws/,
		);
		expect(out).toContain("database not reachable yet, retrying");
		expect(out).not.toContain("secret-pw");
	}, 120_000);

	it("refuses an unsafe production configuration before touching anything", async () => {
		const port = await freePort();
		const api = spawnApi(baseEnv(port, { WCWS_BASE_URL: "http://control.example.com" }));
		children.push(api);
		const code = await api.exited;
		expect(code).toBe(1);
		expect(api.output()).toMatch(/unsafe production configuration.*plain http/);
	}, 120_000);

	it("refuses to start when the master key file is readable by others", async () => {
		const port = await freePort();
		const env = baseEnv(port);
		const keys = join(env.WCWS_DATA_DIR ?? "", "keys");
		mkdirSync(keys, { mode: 0o755 });
		const api = spawnApi(env);
		children.push(api);
		const code = await api.exited;
		expect(code).toBe(1);
		expect(api.output()).toMatch(/insecure data permissions.*chmod 700/);
		children = children.filter((c) => c !== api);
	}, 120_000);
});
