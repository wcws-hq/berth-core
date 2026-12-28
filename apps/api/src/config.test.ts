import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, configWarnings, loadConfig } from "./config";

const base = {
	WCWS_DATA_DIR: "/tmp/wcws-config-test",
	DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db",
};

describe("loadConfig", () => {
	it("applies defaults", () => {
		const c = loadConfig(base);
		expect(c).toMatchObject({
			port: 4100,
			bind: "127.0.0.1",
			baseUrl: "http://127.0.0.1:4100",
			logLevel: "info",
			trustProxy: false,
			secureCookies: false,
		});
		expect(c.paths.keys).toBe("/tmp/wcws-config-test/keys");
		expect(c.trustedOrigins).toEqual(["http://127.0.0.1:4100"]);
	});

	it("validates and normalises values", () => {
		const c = loadConfig({
			...base,
			WCWS_PORT: "4200",
			WCWS_BASE_URL: "https://control.example.com/ignored",
			WCWS_TRUSTED_ORIGINS: "http://localhost:5173, https://alt.example.com",
			WCWS_TRUST_PROXY: "true",
		});
		expect(c.port).toBe(4200);
		expect(c.baseUrl).toBe("https://control.example.com");
		expect(c.secureCookies).toBe(true);
		expect(c.trustProxy).toBe(true);
		expect(c.trustedOrigins).toEqual([
			"https://control.example.com",
			"http://localhost:5173",
			"https://alt.example.com",
		]);
	});

	it("refuses a network-reachable bind with an http base URL unless explicitly allowed", () => {
		expect(() => loadConfig({ ...base, WCWS_BIND: "0.0.0.0" })).toThrow(/WCWS_ALLOW_INSECURE_HTTP/);
		expect(() => loadConfig({ ...base, WCWS_BIND: "192.168.1.5" })).toThrow(ConfigError);
		expect(() =>
			loadConfig({ ...base, WCWS_BIND: "0.0.0.0", WCWS_BASE_URL: "http://10.0.0.5:4100" }),
		).toThrow(ConfigError);
		for (const bind of ["127.0.0.1", "127.0.1.1", "::1", "[::1]", "localhost"]) {
			expect(() => loadConfig({ ...base, WCWS_BIND: bind }), bind).not.toThrow();
		}
		expect(() =>
			loadConfig({ ...base, WCWS_BIND: "0.0.0.0", WCWS_BASE_URL: "https://control.example.com" }),
		).not.toThrow();
		const allowed = loadConfig({
			...base,
			WCWS_BIND: "0.0.0.0",
			WCWS_ALLOW_INSECURE_HTTP: "true",
		});
		expect(allowed.bind).toBe("0.0.0.0");
	});

	it("rejects bad input with a readable error", () => {
		expect(() => loadConfig({ ...base, WCWS_PORT: "99999" })).toThrow(ConfigError);
		expect(() => loadConfig({ ...base, WCWS_LOG_LEVEL: "loud" })).toThrow(/WCWS_LOG_LEVEL/);
		expect(() => loadConfig({ ...base, WCWS_SECRET_KEY: "too-short" })).toThrow(/32 bytes/);
		expect(() => loadConfig({ WCWS_DATA_DIR: "/tmp/wcws-config-test-none" })).toThrow(
			/DATABASE_URL/,
		);
		expect(() => loadConfig({ ...base, DATABASE_URL: "mysql://x" })).toThrow(/postgres/);
	});

	it("reads pool, timeout, shutdown and retention settings with sane defaults and bounds", () => {
		const c = loadConfig(base);
		expect(c.db).toEqual({
			poolMax: 10,
			statementTimeoutMs: 30_000,
			idleTimeoutSec: 30,
			connectTimeoutSec: 10,
			startupWaitMs: 60_000,
		});
		expect(c.shutdownTimeoutMs).toBe(25_000);
		expect(c.limits).toEqual({ streamsPerUser: 40, streamsPerOrg: 200 });
		expect(c.retention).toEqual({ deploymentLogDays: 30, webhookDeliveryDays: 14 });
		const tuned = loadConfig({
			...base,
			WCWS_DB_POOL_MAX: "25",
			WCWS_DB_STARTUP_WAIT_SEC: "0",
			WCWS_SHUTDOWN_TIMEOUT_SEC: "40",
		});
		expect(tuned.db.poolMax).toBe(25);
		expect(tuned.db.startupWaitMs).toBe(0);
		expect(tuned.shutdownTimeoutMs).toBe(40_000);
		expect(() => loadConfig({ ...base, WCWS_DB_POOL_MAX: "0" })).toThrow(/WCWS_DB_POOL_MAX/);
		expect(() => loadConfig({ ...base, WCWS_DB_POOL_MAX: "5000" })).toThrow(/WCWS_DB_POOL_MAX/);
		expect(() => loadConfig({ ...base, WCWS_SHUTDOWN_TIMEOUT_SEC: "0" })).toThrow(ConfigError);
	});

	describe("NODE_ENV=production", () => {
		const prod = { ...base, NODE_ENV: "production" };

		it("is marked production and accepts the loopback http combination the dev stack uses", () => {
			expect(loadConfig(prod).production).toBe(true);
			expect(loadConfig(base).production).toBe(false);
		});

		it("refuses plain http on a public host name even when bound to loopback", () => {
			expect(() => loadConfig({ ...prod, WCWS_BASE_URL: "http://control.example.com" })).toThrow(
				/WCWS_BASE_URL.*plain http/,
			);
			expect(() =>
				loadConfig({
					...prod,
					WCWS_BASE_URL: "http://control.example.com",
					WCWS_ALLOW_INSECURE_HTTP: "true",
				}),
			).not.toThrow();
			// Outside production the same value is allowed (a laptop behind a local proxy).
			expect(() =>
				loadConfig({ ...base, WCWS_BASE_URL: "http://control.example.com" }),
			).not.toThrow();
		});

		it("refuses a non-https gateway URL and plain-http trusted origins", () => {
			expect(() => loadConfig({ ...prod, WCWS_GATEWAY_URL: "http://gw.example.com:4443" })).toThrow(
				/WCWS_GATEWAY_URL must be https/,
			);
			expect(() =>
				loadConfig({ ...prod, WCWS_TRUSTED_ORIGINS: "http://evil.example.com" }),
			).toThrow(/WCWS_TRUSTED_ORIGINS/);
			expect(() =>
				loadConfig({ ...prod, WCWS_TRUSTED_ORIGINS: "http://localhost:5173" }),
			).not.toThrow();
		});

		it("refuses a placeholder master key", () => {
			const zeros = Buffer.alloc(32).toString("base64");
			expect(() => loadConfig({ ...prod, WCWS_SECRET_KEY: zeros })).toThrow(/repeated byte/);
			const real = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1)).toString("base64");
			expect(() => loadConfig({ ...prod, WCWS_SECRET_KEY: real })).not.toThrow();
			// Not production: no opinion.
			expect(() => loadConfig({ ...base, WCWS_SECRET_KEY: zeros })).not.toThrow();
		});

		it("ignores data/.env: only the process environment configures a deployed instance", () => {
			const dir = mkdtempSync(join(tmpdir(), "wcws-config-prod-"));
			writeFileSync(
				join(dir, ".env"),
				"DATABASE_URL=postgres://dev:pw@127.0.0.1:54330/dev\nWCWS_PORT=9999\n",
			);
			expect(() => loadConfig({ WCWS_DATA_DIR: dir, NODE_ENV: "production" })).toThrow(
				/DATABASE_URL is not set$/,
			);
			const c = loadConfig({
				WCWS_DATA_DIR: dir,
				NODE_ENV: "production",
				DATABASE_URL: base.DATABASE_URL,
			});
			expect(c.port).toBe(4100);
			expect(c.databaseUrl).toBe(base.DATABASE_URL);
		});
	});

	describe("configWarnings", () => {
		it("warns about https without a trusted proxy, debug logging and oversized pools", () => {
			const warnings = configWarnings(
				loadConfig({
					...base,
					WCWS_BASE_URL: "https://control.example.com",
					WCWS_LOG_LEVEL: "debug",
					WCWS_DB_POOL_MAX: "80",
				}),
			);
			expect(warnings).toHaveLength(3);
			expect(configWarnings(loadConfig(base))).toEqual([]);
		});
	});

	it("falls back to data/.env for DATABASE_URL", () => {
		const dir = mkdtempSync(join(tmpdir(), "wcws-config-"));
		writeFileSync(join(dir, ".env"), "DATABASE_URL=postgres://wcws:pw@127.0.0.1:54330/wcws\n");
		expect(loadConfig({ WCWS_DATA_DIR: dir }).databaseUrl).toBe(
			"postgres://wcws:pw@127.0.0.1:54330/wcws",
		);
	});
});

describe("single-server mode", () => {
	const url = { WCWS_BASE_URL: "https://control.example.com" };

	it("reserves nothing unless the installer turned it on", () => {
		expect(loadConfig({ ...base, ...url }).reservedHosts).toEqual([]);
		expect(loadConfig({ ...base, ...url, WCWS_SINGLE_SERVER: "0" }).reservedHosts).toEqual([]);
	});

	it("reserves the host name of the public URL, without its port, when it is on", () => {
		for (const on of ["1", "true"]) {
			expect(
				loadConfig({
					...base,
					WCWS_BASE_URL: "https://control.example.com:8443/x",
					WCWS_SINGLE_SERVER: on,
				}).reservedHosts,
			).toEqual(["control.example.com"]);
		}
	});

	it("refuses a value that is not a boolean", () => {
		expect(() => loadConfig({ ...base, ...url, WCWS_SINGLE_SERVER: "yes" })).toThrow(ConfigError);
	});
});
