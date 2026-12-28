/**
 * Programs a database import runs inside its job container with `node -e`. They are source text here because the
 * container has Node and nothing else that speaks to a Redis server or tells servers apart. Neither program takes
 * a credential on its command line: the endpoints arrive as environment variables (`SRC_*`, `DST_*`), and output
 * that is a structured result starts with `@berth ` and tab-separated fields.
 *
 * Written without template literals and `console`, so they can sit inside a template literal here and pass the
 * repository's source checks.
 */

/**
 * Works out what kind of server answers on `SRC_HOST:SRC_PORT`, without logging in: a MySQL or MariaDB server speaks
 * first (protocol 10 greeting with its version string); PostgreSQL answers an SSLRequest with `S` or `N`; Redis answers
 * an inline `PING`; MongoDB answers an `OP_MSG` hello. Prints `@berth detect<TAB>engine<TAB>version` or exits 2.
 */
export const DETECT_SCRIPT = String.raw`"use strict";
const net = require("node:net");
const host = process.env.SRC_HOST;
const port = Number(process.env.SRC_PORT);
const CONNECT_MS = 10000;
const GREETING_MS = 2500;
const SETTLE_MS = 150;

function say(line) { process.stdout.write(line + "\n"); }

function exchange(send, waitMs) {
	return new Promise((resolve) => {
		const chunks = [];
		let done = false;
		let timer;
		const sock = net.connect({ host: host, port: port });
		const finish = (err) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			sock.destroy();
			resolve({ data: Buffer.concat(chunks), error: err ? (err.code || "ERROR") : null });
		};
		sock.setTimeout(CONNECT_MS, () => finish({ code: "ETIMEDOUT" }));
		sock.on("connect", () => {
			sock.setTimeout(0);
			timer = setTimeout(() => finish(null), waitMs);
			if (send) sock.write(send);
		});
		sock.on("data", (d) => {
			chunks.push(d);
			clearTimeout(timer);
			timer = setTimeout(() => finish(null), SETTLE_MS);
		});
		sock.on("error", finish);
		sock.on("close", () => finish(null));
	});
}

function int32(n) { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b; }

function mongoHello() {
	const doc = Buffer.concat([
		Buffer.from([0x10]), Buffer.from("hello\0"), int32(1),
		Buffer.from([0x02]), Buffer.from("$db\0"), int32(6), Buffer.from("admin\0"),
		Buffer.from([0x00]),
	]);
	const body = Buffer.concat([int32(0), Buffer.from([0x00]), int32(doc.length + 4), doc]);
	return Buffer.concat([int32(16 + body.length), int32(1), int32(0), int32(2013), body]);
}

const SSL_REQUEST = Buffer.from([0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);

function mysqlGreeting(d) {
	if (d.length < 6) return null;
	if (d[4] === 0xff) return "";
	if (d[4] !== 0x0a) return null;
	const end = d.indexOf(0, 5);
	return d.toString("latin1", 5, end === -1 ? d.length : end);
}

async function main() {
	const first = await exchange(null, GREETING_MS);
	if (first.error && first.data.length === 0) {
		process.stderr.write("Could not connect to " + host + ":" + port + " (" + first.error + ").\n");
		process.exit(2);
	}
	const version = mysqlGreeting(first.data);
	if (version !== null) {
		const maria = /mariadb/i.test(version);
		const clean = version.replace(/^5\.5\.5-/, "").split("-")[0];
		say("@berth detect\t" + (maria ? "mariadb" : "mysql") + "\t" + clean);
		return;
	}
	const pg = (await exchange(SSL_REQUEST, GREETING_MS)).data;
	const pgError = pg.length > 5 && pg[0] === 0x45 && pg.readInt32BE(1) === pg.length - 1;
	if ((pg.length === 1 && (pg[0] === 0x53 || pg[0] === 0x4e)) || pgError) {
		say("@berth detect\tpostgres\t");
		return;
	}
	const redis = (await exchange(Buffer.from("PING\r\n"), GREETING_MS)).data.toString("latin1");
	if (/^[+-](PONG|NOAUTH|DENIED|ERR|WRONGPASS|LOADING)/.test(redis)) {
		say("@berth detect\tredis\t");
		return;
	}
	const mongo = (await exchange(mongoHello(), GREETING_MS)).data;
	if (mongo.length >= 16) {
		const op = mongo.readInt32LE(12);
		if (op === 2013 || op === 1) {
			say("@berth detect\tmongo\t");
			return;
		}
	}
	process.stderr.write(
		"Nothing Berth can import from answered on " + host + ":" + port +
		". It looked for PostgreSQL, MySQL, MariaDB, MongoDB and Redis. Use a connection URL to name the engine.\n",
	);
	process.exit(2);
}

main().catch((e) => { process.stderr.write(String(e && e.message ? e.message : e) + "\n"); process.exit(1); });
`;

/**
 * The Redis side of an import, by `BERTH_MODE`. Speaks RESP over TCP (TLS when `SRC_TLS` or `DST_TLS` is `require` or
 * `verify`), binary safe, pipelined:
 *
 * - `probe`: version, memory in use and key count of the source.
 * - `import`: `SCAN` the source and, for every key, `PTTL` and `DUMP` there and `RESTORE` with the remaining time to
 *   live here. A key that already exists is left alone (identical content counts as copied) and makes the import
 *   fail at the end, so nothing is overwritten silently. Key names are never printed.
 * - `backup`: the target's whole dataset as a native RDB file (`REPLCONF rdb-only`, `SYNC`) in `/work`.
 * - `wipe`: `FLUSHALL` on the target.
 * - `verify`: key counts of both sides.
 */
export const REDIS_SCRIPT = String.raw`"use strict";
const net = require("node:net");
const tls = require("node:tls");
const fs = require("node:fs");

const MODE = process.env.BERTH_MODE;
const WORK = process.env.WORK_DIR || "/work";
const BATCH = 200;
const PROGRESS_EVERY = 10000;
const SAMPLE_ERRORS = 3;

class RedisError extends Error {}

function say(line) { process.stdout.write(line + "\n"); }
function result() { say("@berth " + Array.prototype.join.call(arguments, "\t")); }

function encode(args) {
	const parts = [Buffer.from("*" + args.length + "\r\n")];
	for (const a of args) {
		const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
		parts.push(Buffer.from("$" + b.length + "\r\n"), b, Buffer.from("\r\n"));
	}
	return Buffer.concat(parts);
}

/** Parses one reply at pos: [value, nextPos], or null when the buffer ends inside it. */
function parseOne(buf, pos) {
	if (pos >= buf.length) return null;
	const type = buf[pos];
	const eol = buf.indexOf("\r\n", pos);
	if (eol === -1) return null;
	const line = buf.toString("latin1", pos + 1, eol);
	const next = eol + 2;
	switch (type) {
		case 0x2b: return [line, next];
		case 0x2d: return [new RedisError(line), next];
		case 0x3a: return [Number(line), next];
		case 0x24: {
			const len = Number(line);
			if (len < 0) return [null, next];
			if (buf.length < next + len + 2) return null;
			return [buf.subarray(next, next + len), next + len + 2];
		}
		case 0x2a: {
			const n = Number(line);
			if (n < 0) return [null, next];
			const items = [];
			let p = next;
			for (let i = 0; i < n; i++) {
				const r = parseOne(buf, p);
				if (r === null) return null;
				items.push(r[0]);
				p = r[1];
			}
			return [items, p];
		}
		default:
			throw new Error("unexpected reply type " + String.fromCharCode(type));
	}
}

function must(reply, what) {
	if (reply instanceof RedisError) throw new Error(what + ": " + reply.message);
	return reply;
}

function open(side) {
	const host = process.env[side + "_HOST"];
	const port = Number(process.env[side + "_PORT"]);
	const tlsMode = process.env[side + "_TLS"] || "default";
	const user = process.env[side + "_USER"] || "";
	const password = process.env[side + "_PASSWORD"] || "";
	const dbIndex = Number(process.env[side + "_DB"] || "0");
	return new Promise((resolve, reject) => {
		const plain = tlsMode === "default";
		const sock = plain
			? net.connect({ host: host, port: port })
			: tls.connect({ host: host, port: port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: tlsMode === "verify" });
		const client = { sock: sock, pending: [], buf: Buffer.alloc(0), raw: null, onclose: null, closed: null };
		const fail = (err) => {
			if (client.closed) return;
			client.closed = err instanceof Error ? err : new Error("The connection to " + host + ":" + port + " closed.");
			for (const w of client.pending.splice(0)) w.reject(client.closed);
			if (client.onclose) client.onclose(client.closed);
		};
		sock.setTimeout(15000, () => { sock.destroy(new Error("Timed out connecting to " + host + ":" + port + ".")); });
		sock.on("data", (chunk) => {
			if (client.raw) { client.raw(chunk); return; }
			client.buf = Buffer.concat([client.buf, chunk]);
			for (;;) {
				let r;
				try { r = parseOne(client.buf, 0); } catch (e) { sock.destroy(e); return; }
				if (r === null) break;
				client.buf = client.buf.subarray(r[1]);
				const waiter = client.pending.shift();
				if (waiter) waiter.resolve(r[0]);
			}
		});
		sock.on("error", fail);
		sock.on("close", () => fail(null));
		client.call = (args) => new Promise((res, rej) => {
			if (client.closed) { rej(client.closed); return; }
			client.pending.push({ resolve: res, reject: rej });
			sock.write(encode(args));
		});
		sock.once(plain ? "connect" : "secureConnect", async () => {
			sock.setTimeout(0);
			try {
				if (password) {
					must(await client.call(user && user !== "default" ? ["AUTH", user, password] : ["AUTH", password]), "AUTH");
				}
				if (dbIndex > 0) must(await client.call(["SELECT", String(dbIndex)]), "SELECT");
				resolve(client);
			} catch (e) {
				sock.destroy();
				reject(e);
			}
		});
		sock.once("error", reject);
	});
}

async function probe() {
	const c = await open("SRC");
	const info = must(await c.call(["INFO"]), "INFO").toString("utf8");
	const version = (/redis_version:(\S+)/.exec(info) || [])[1] || "";
	const used = Number((/used_memory:(\d+)/.exec(info) || [])[1] || "0");
	const keys = must(await c.call(["DBSIZE"]), "DBSIZE");
	result("info", "redis", version, used, keys);
	c.sock.destroy();
}

async function copy() {
	const src = await open("SRC");
	const dst = await open("DST");
	let cursor = "0";
	let copied = 0;
	let existing = 0;
	let failed = 0;
	let gone = 0;
	let nextProgress = PROGRESS_EVERY;
	const samples = [];
	do {
		const page = must(await src.call(["SCAN", cursor, "COUNT", String(BATCH)]), "SCAN");
		cursor = page[0].toString("latin1");
		const keys = page[1];
		const reads = keys.flatMap((k) => [src.call(["PTTL", k]), src.call(["DUMP", k])]);
		const read = await Promise.all(reads);
		const live = [];
		for (let i = 0; i < keys.length; i++) {
			const ttl = must(read[2 * i], "PTTL");
			const payload = must(read[2 * i + 1], "DUMP");
			if (payload === null || ttl === 0 || ttl === -2) { gone++; continue; }
			live.push({ key: keys[i], payload: payload, ttl: ttl > 0 ? ttl : 0 });
		}
		const answers = await Promise.all(live.map((e) => dst.call(["RESTORE", e.key, String(e.ttl), e.payload])));
		for (let i = 0; i < live.length; i++) {
			const a = answers[i];
			if (!(a instanceof RedisError)) { copied++; continue; }
			if (/^BUSYKEY/.test(a.message)) {
				const have = await dst.call(["DUMP", live[i].key]);
				if (Buffer.isBuffer(have) && have.equals(live[i].payload)) copied++;
				else existing++;
			} else {
				failed++;
				if (samples.length < SAMPLE_ERRORS) samples.push(a.message);
			}
		}
		if (copied >= nextProgress) {
			say("Copied " + copied + " keys so far.");
			nextProgress = copied + PROGRESS_EVERY;
		}
	} while (cursor !== "0");
	say("Copied " + copied + " keys. Skipped " + gone + " that expired or vanished while copying.");
	result("copied", copied, existing, failed, gone);
	src.sock.destroy();
	dst.sock.destroy();
	if (existing > 0) {
		throw new Error(existing + " keys already exist in the target with different content and were left as they are. Empty the target first, or remove them.");
	}
	if (failed > 0) {
		throw new Error(failed + " keys could not be restored. First errors: " + samples.join("; "));
	}
}

async function backup() {
	const c = await open("DST");
	const file = WORK + "/safety-backup.rdb";
	fs.rmSync(file, { force: true });
	await c.call(["REPLCONF", "rdb-only", "1"]).catch(() => null);
	const out = fs.createWriteStream(file);
	await new Promise((resolve, reject) => {
		let head = Buffer.alloc(0);
		let mode = null;
		let remaining = 0;
		let mark = null;
		let held = Buffer.alloc(0);
		const finish = () => {
			c.raw = null;
			c.onclose = null;
			c.sock.destroy();
			out.end(resolve);
		};
		const body = (chunk) => {
			if (mode === "len") {
				const take = Math.min(remaining, chunk.length);
				out.write(chunk.subarray(0, take));
				remaining -= take;
				if (remaining === 0) finish();
				return;
			}
			held = Buffer.concat([held, chunk]);
			const at = held.indexOf(mark);
			if (at !== -1) { out.write(held.subarray(0, at)); finish(); return; }
			const keep = mark.length - 1;
			if (held.length > keep) {
				out.write(held.subarray(0, held.length - keep));
				held = held.subarray(held.length - keep);
			}
		};
		c.onclose = () => reject(new Error("The connection closed before the dump was complete."));
		c.raw = (chunk) => {
			try {
				if (mode !== null) { body(chunk); return; }
				head = Buffer.concat([head, chunk]);
				let i = 0;
				while (i < head.length && head[i] === 0x0a) i++;
				const eol = head.indexOf("\r\n", i);
				if (eol === -1) {
					if (head.length > 4096) throw new Error("unexpected answer to SYNC");
					return;
				}
				const line = head.toString("latin1", i, eol);
				if (line[0] === "-") throw new Error("SYNC was refused: " + line.slice(1));
				if (line[0] !== "$") throw new Error("unexpected answer to SYNC");
				if (line.startsWith("$EOF:")) { mode = "eof"; mark = Buffer.from(line.slice(5), "latin1"); }
				else { mode = "len"; remaining = Number(line.slice(1)); }
				const rest = head.subarray(eol + 2);
				if (rest.length > 0) body(rest);
			} catch (e) {
				c.sock.destroy();
				reject(e);
			}
		};
		c.sock.write("SYNC\r\n");
	});
	const size = fs.statSync(file).size;
	const magic = Buffer.alloc(5);
	const fd = fs.openSync(file, "r");
	fs.readSync(fd, magic, 0, 5, 0);
	fs.closeSync(fd);
	if (size === 0 || magic.toString("latin1") !== "REDIS") throw new Error("The dump of the target is empty or not an RDB file.");
	result("backup", file, size);
}

async function wipe() {
	const c = await open("DST");
	const reply = must(await c.call(["FLUSHALL"]), "FLUSHALL");
	if (reply !== "OK") throw new Error("FLUSHALL answered " + reply);
	c.sock.destroy();
}

async function verify() {
	for (const side of [["SRC", "src"], ["DST", "dst"]]) {
		const c = await open(side[0]);
		const keys = must(await c.call(["DBSIZE"]), "DBSIZE");
		result("objects", side[1], keys);
		result("count", side[1], "keys", keys);
		c.sock.destroy();
	}
}

const modes = { probe: probe, import: copy, backup: backup, wipe: wipe, verify: verify };

if (!modes[MODE]) { process.stderr.write("Unknown mode " + MODE + "\n"); process.exit(1); }
modes[MODE]().then(
	() => process.exit(0),
	(e) => { process.stderr.write(String(e && e.message ? e.message : e) + "\n"); process.exit(1); },
);
`;
