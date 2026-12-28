import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
	flushLogging,
	getLogger,
	initLogging,
	queryLogs,
	scrubString,
	withLogContext,
} from "../src";

function sink() {
	const lines: string[] = [];
	const stream = new Writable({
		write(chunk: Buffer, _e, cb) {
			lines.push(chunk.toString());
			cb();
		},
	});
	return { lines, stream };
}

describe("logger", () => {
	it("redacts sensitive keys and tags module and context", async () => {
		const { lines, stream } = sink();
		await initLogging({ service: "test", level: "debug", destination: stream });
		const log = getLogger("deploy");
		await withLogContext({ requestId: "req_1" }, async () => {
			log.info({ password: "hunter2", nested: { token: "abc" }, ok: 1 }, "starting");
		});
		const rec = JSON.parse(lines.join("").trim().split("\n")[0] ?? "{}");
		expect(rec.module).toBe("deploy");
		expect(rec.requestId).toBe("req_1");
		expect(rec.password).toBe("[redacted]");
		expect(rec.nested.token).toBe("[redacted]");
		expect(rec.ok).toBe(1);
		expect(lines.join("")).not.toContain("hunter2");
	});

	it("keeps a queryable ring buffer with level and module filters", async () => {
		const { stream } = sink();
		await initLogging({ service: "test", level: "debug", destination: stream });
		getLogger("alpha").debug("quiet");
		getLogger("alpha").error("boom happened");
		getLogger("beta").warn("careful");
		expect(queryLogs({ module: "alpha", level: "warn" }).map((r) => r.msg)).toEqual([
			"boom happened",
		]);
		expect(queryLogs({ search: "careful" })).toHaveLength(1);
	});

	it("loggers created before init pick up the configured root", async () => {
		const early = getLogger("early");
		const { lines, stream } = sink();
		await initLogging({ service: "late", destination: stream });
		early.info("hello");
		expect(lines.join("")).toContain('"service":"late"');
	});

	it("scrubs join tokens, bearer tokens, URL credentials and private keys from text", () => {
		const text =
			"join wcws_join_v1.abc123 Bearer abcdefghijkl https://user:pw@host/x -----BEGIN PRIVATE KEY-----\nxx\n-----END PRIVATE KEY-----";
		const out = scrubString(text);
		expect(out).not.toMatch(/abc123|abcdefghijkl|user:pw|xx/);
	});

	it("scrubs credentials in any URL scheme, not just http", () => {
		expect(scrubString("connect postgres://wcws:hunter2@db:5432/wcws failed")).not.toContain(
			"hunter2",
		);
		expect(scrubString("amqps://user:s3cret@mq/vhost")).toBe("amqps://[redacted]@mq/vhost");
	});

	it("redacts credential-shaped keys at any depth without an explicit list entry", async () => {
		const { lines, stream } = sink();
		await initLogging({ service: "test", level: "debug", destination: stream });
		const leaks = {
			instanceSecret: "leak-instance",
			enrollToken: "leak-enroll",
			webhookSecret: "leak-webhook",
			webhookUrl: "https://hooks.example.com/services/leak-hook-path",
			databaseUrl: "postgres://u:leak-dbpass@db/x",
			botToken: "leak-bot",
			caKeyPem: "leak-ca",
			serverKeyPem: "leak-server",
			registryPassword: "leak-registry",
		};
		getLogger("redact").info(
			{
				...leaks,
				nested: { deeper: [{ clientSecretValue: "leak-deep", rootPassword: "leak-root" }] },
				// Look like credentials but are not: ids, counts, names and hashes stay readable.
				tokenHash: "hash-ok",
				secretName: "DB_PASSWORD",
				tokenCount: 3,
				passwordAad: "aad-ok",
				requestId: "keep-me",
			},
			"fields",
		);
		const out = lines.join("");
		expect(out).not.toContain("leak-");
		const rec = JSON.parse(out.trim().split("\n")[0] ?? "{}");
		for (const key of Object.keys(leaks)) expect(rec[key], key).toBe("[redacted]");
		expect(rec.nested.deeper[0].clientSecretValue).toBe("[redacted]");
		expect(rec.tokenHash).toBe("hash-ok");
		expect(rec.secretName).toBe("DB_PASSWORD");
		expect(rec.tokenCount).toBe(3);
		expect(rec.passwordAad).toBe("aad-ok");
		expect(rec.requestId).toBe("keep-me");
	});

	it("leaves Error objects intact for the error serializer and survives cycles", async () => {
		const { lines, stream } = sink();
		await initLogging({ service: "test", level: "debug", destination: stream });
		const loop: Record<string, unknown> = { name: "loop" };
		loop.self = loop;
		getLogger("shape").error({ err: new Error("visible message"), loop }, "failed");
		const out = lines.join("");
		expect(out).toContain("visible message");
		expect(out).toContain('"name":"loop"');
	});

	it("redacts a shared reference everywhere it appears", async () => {
		const { lines, stream } = sink();
		await initLogging({ service: "test", level: "debug", destination: stream });
		const shared = { token: "leak-shared", label: "ok" };
		getLogger("shape").info({ first: shared, second: shared, list: [shared, shared] }, "twice");
		expect(lines.join("")).not.toContain("leak-shared");
	});

	it("flushLogging is safe to call without a log file", () => {
		expect(() => flushLogging()).not.toThrow();
	});
});
