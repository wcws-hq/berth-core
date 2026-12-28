import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { REDIS_SCRIPT } from "./import-node-scripts";

const run = promisify(execFile);

type Entry = { payload: Buffer; ttl: number };

/** A Redis server that speaks just enough RESP for the copy program, with binary-safe values. */
class FakeRedis {
	readonly store = new Map<string, Entry>();
	readonly commands: string[] = [];
	rdb = Buffer.concat([Buffer.from("REDIS0011"), Buffer.from([0, 13, 10, 0xff])]);
	eofSync = false;
	private server: Server;
	port = 0;

	constructor(private readonly password: string | null = null) {
		this.server = createServer((s) => this.serve(s));
	}

	async start(): Promise<void> {
		await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
		const addr = this.server.address();
		this.port = typeof addr === "object" && addr ? addr.port : 0;
	}

	stop(): void {
		this.server.close();
	}

	set(key: string, value: string, ttl = -1): void {
		this.store.set(key, { payload: Buffer.from(`\r\n${value}\r\n\u0000`, "latin1"), ttl });
	}

	private serve(s: Socket): void {
		let buf: Buffer = Buffer.alloc(0);
		let authed = this.password === null;
		s.on("error", () => undefined);
		s.on("data", (chunk) => {
			buf = Buffer.concat([buf, Buffer.from(chunk)]);
			for (;;) {
				const parsed = parseRequest(buf);
				if (!parsed) return;
				buf = buf.subarray(parsed.used);
				const args = parsed.args;
				const name = (args[0] ?? Buffer.alloc(0)).toString().toUpperCase();
				this.commands.push(name);
				if (name === "AUTH") {
					if (args[1]?.toString() === this.password) {
						authed = true;
						s.write("+OK\r\n");
					} else s.write("-WRONGPASS invalid username-password pair\r\n");
					continue;
				}
				if (!authed) {
					s.write("-NOAUTH Authentication required.\r\n");
					continue;
				}
				this.answer(s, name, args);
			}
		});
	}

	private answer(s: Socket, name: string, args: Buffer[]): void {
		const bulk = (b: Buffer) =>
			Buffer.concat([Buffer.from(`$${b.length}\r\n`), b, Buffer.from("\r\n")]);
		const key = args[1]?.toString("latin1") ?? "";
		switch (name) {
			case "INFO":
				s.write(bulk(Buffer.from("# Server\r\nredis_version:7.4.1\r\nused_memory:2048\r\n")));
				return;
			case "DBSIZE":
				s.write(`:${this.store.size}\r\n`);
				return;
			case "SCAN": {
				const keys = [...this.store.keys()].map((k) => bulk(Buffer.from(k, "latin1")));
				s.write(Buffer.concat([Buffer.from(`*2\r\n$1\r\n0\r\n*${keys.length}\r\n`), ...keys]));
				return;
			}
			case "PTTL":
				s.write(`:${this.store.get(key)?.ttl ?? -2}\r\n`);
				return;
			case "DUMP": {
				const e = this.store.get(key);
				s.write(e ? bulk(e.payload) : "$-1\r\n");
				return;
			}
			case "RESTORE":
				if (this.store.has(key)) s.write("-BUSYKEY Target key name already exists.\r\n");
				else {
					const ttl = Number(args[2]?.toString());
					this.store.set(key, { payload: args[3] ?? Buffer.alloc(0), ttl: ttl === 0 ? -1 : ttl });
					s.write("+OK\r\n");
				}
				return;
			case "FLUSHALL":
				this.store.clear();
				s.write("+OK\r\n");
				return;
			case "REPLCONF":
				s.write("+OK\r\n");
				return;
			case "SYNC": {
				s.write("\n\n");
				if (this.eofSync) {
					const mark = "a".repeat(40);
					s.write(
						Buffer.concat([
							Buffer.from(`$EOF:${mark}\r\n`),
							this.rdb,
							Buffer.from(mark),
							Buffer.from("*1\r\n$4\r\nPING\r\n"),
						]),
					);
				} else s.write(Buffer.concat([Buffer.from(`$${this.rdb.length}\r\n`), this.rdb]));
				return;
			}
			case "SELECT":
				s.write("+OK\r\n");
				return;
			default:
				s.write(`-ERR unknown command '${name}'\r\n`);
		}
	}
}

function parseRequest(buf: Buffer): { args: Buffer[]; used: number } | null {
	if (buf.length === 0) return null;
	if (buf[0] !== 0x2a) {
		// An inline command, as `SYNC\r\n` is sent.
		const end = buf.indexOf("\r\n");
		if (end === -1) return null;
		const words = buf.toString("latin1", 0, end).split(" ");
		return { args: words.map((w) => Buffer.from(w, "latin1")), used: end + 2 };
	}
	let eol = buf.indexOf("\r\n");
	if (eol === -1) return null;
	const n = Number(buf.toString("latin1", 1, eol));
	let pos = eol + 2;
	const args: Buffer[] = [];
	for (let i = 0; i < n; i++) {
		eol = buf.indexOf("\r\n", pos);
		if (eol === -1) return null;
		const len = Number(buf.toString("latin1", pos + 1, eol));
		const start = eol + 2;
		if (buf.length < start + len + 2) return null;
		args.push(buf.subarray(start, start + len));
		pos = start + len + 2;
	}
	return { args, used: pos };
}

const servers: FakeRedis[] = [];
const dirs: string[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.stop();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function fake(password: string | null = null): Promise<FakeRedis> {
	const s = new FakeRedis(password);
	await s.start();
	servers.push(s);
	return s;
}

async function program(mode: string, env: Record<string, string>) {
	const work = mkdtempSync(join(tmpdir(), "berth-redis-"));
	dirs.push(work);
	try {
		const { stdout, stderr } = await run(process.execPath, ["-e", REDIS_SCRIPT], {
			env: { PATH: process.env.PATH ?? "", BERTH_MODE: mode, WORK_DIR: work, ...env },
		});
		return { code: 0, stdout, stderr, work };
	} catch (e) {
		const err = e as { code?: number; stdout?: string; stderr?: string };
		return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "", work };
	}
}

const side = (prefix: "SRC" | "DST", s: FakeRedis, password = "") => ({
	[`${prefix}_HOST`]: "127.0.0.1",
	[`${prefix}_PORT`]: String(s.port),
	[`${prefix}_PASSWORD`]: password,
});

describe("the Redis copy program, against a fake server", () => {
	it("probe reports version, memory and key count", async () => {
		const src = await fake();
		src.set("a", "1");
		src.set("b", "2");
		const r = await program("probe", side("SRC", src));
		expect(r.code).toBe(0);
		expect(r.stdout).toContain("@berth info\tredis\t7.4.1\t2048\t2");
	});

	it("copies every key with its content and remaining time to live, binary safe", async () => {
		const src = await fake("srcpw-123456");
		const dst = await fake("dstpw-654321");
		src.set("plain", "x");
		src.set("with ttl", "y", 5000);
		src.set("odd\r\nname", "z");
		const r = await program("import", {
			...side("SRC", src, "srcpw-123456"),
			...side("DST", dst, "dstpw-654321"),
		});
		expect(r.code).toBe(0);
		expect(dst.store.size).toBe(3);
		for (const [k, e] of src.store) {
			expect(dst.store.get(k)?.payload.equals(e.payload)).toBe(true);
		}
		expect(dst.store.get("with ttl")?.ttl).toBe(5000);
		expect(dst.store.get("plain")?.ttl).toBe(-1);
		expect(r.stdout).toContain("@berth copied\t3\t0\t0\t0");
		expect(r.stdout + r.stderr).not.toContain("srcpw-123456");
	});

	it("leaves a key that exists with different content alone and fails the import", async () => {
		const src = await fake();
		const dst = await fake();
		src.set("same", "1");
		src.set("clash", "new");
		dst.set("same", "1");
		dst.set("clash", "old");
		const before = dst.store.get("clash")?.payload.toString("latin1");
		const r = await program("import", { ...side("SRC", src), ...side("DST", dst) });
		expect(r.code).not.toBe(0);
		expect(r.stderr).toMatch(/already exist/);
		expect(dst.store.get("clash")?.payload.toString("latin1")).toBe(before);
	});

	it("skips keys that vanished between listing and reading", async () => {
		const src = await fake();
		const dst = await fake();
		src.set("gone", "1", 0);
		src.set("kept", "2");
		const r = await program("import", { ...side("SRC", src), ...side("DST", dst) });
		expect(r.code).toBe(0);
		expect([...dst.store.keys()]).toEqual(["kept"]);
	});

	it("wipes with FLUSHALL, and verifies counts of both sides", async () => {
		const src = await fake();
		const dst = await fake();
		src.set("a", "1");
		dst.set("x", "1");
		dst.set("y", "2");
		const v = await program("verify", { ...side("SRC", src), ...side("DST", dst) });
		expect(v.stdout).toContain("@berth objects\tsrc\t1");
		expect(v.stdout).toContain("@berth count\tdst\tkeys\t2");
		const w = await program("wipe", side("DST", dst));
		expect(w.code).toBe(0);
		expect(dst.store.size).toBe(0);
		expect(dst.commands).toContain("FLUSHALL");
	});

	it("fails on a wrong password without echoing it", async () => {
		const src = await fake("right-password-1");
		const r = await program("probe", side("SRC", src, "wrong-password-2"));
		expect(r.code).not.toBe(0);
		expect(r.stderr).toMatch(/WRONGPASS/);
		expect(r.stderr + r.stdout).not.toContain("wrong-password-2");
	});

	it("writes the target's RDB dump, in length mode and in EOF mode, and checks it", async () => {
		for (const eof of [false, true]) {
			const dst = await fake();
			dst.eofSync = eof;
			const r = await program("backup", side("DST", dst));
			expect(r.code, r.stderr).toBe(0);
			expect(r.stdout).toContain(`@berth backup\t${r.work}/safety-backup.rdb\t${dst.rdb.length}`);
			expect(readFileSync(join(r.work, "safety-backup.rdb")).equals(dst.rdb)).toBe(true);
		}
	});

	it("refuses a dump that is not an RDB file", async () => {
		const dst = await fake();
		dst.rdb = Buffer.from("not an rdb");
		const r = await program("backup", side("DST", dst));
		expect(r.code).not.toBe(0);
		expect(r.stderr).toMatch(/not an RDB/);
	});
});
