import { describe, expect, it } from "vitest";
import {
	type BackupStatus,
	backupBanner,
	buildChecklist,
	diskUsedRatio,
	downloadName,
	formatUptime,
	type PlatformInfo,
	type SelfCheck,
} from "./web-server-model";

const info = (over: Partial<PlatformInfo> = {}): PlatformInfo => ({
	version: "0.1.0",
	nodeVersion: "v24.0.0",
	uptimeSec: 100,
	baseUrl: "https://control.example.com",
	baseUrlHttps: true,
	baseHost: "control.example.com",
	gatewayUrl: "https://control.example.com:4443",
	gatewayHost: "control.example.com",
	secureCookies: true,
	trustProxy: true,
	bind: "0.0.0.0",
	port: 4100,
	loopbackBind: false,
	database: { ok: true, latencyMs: 2, serverVersion: "17.2", error: null },
	dataDir: { path: "/data", freeBytes: 50, totalBytes: 100, usage: [] },
	masterKey: { source: "file", path: "/data/keys/master.keys.json" },
	...over,
});

const check = (over: Partial<SelfCheck> = {}): SelfCheck => ({
	base: { host: "control.example.com", kind: "dns", addresses: ["203.0.113.5"], error: null },
	gateway: { host: "control.example.com", kind: "dns", addresses: ["203.0.113.5"], error: null },
	request: { forwardedProto: "https", host: "control.example.com", hostMatchesBaseUrl: true },
	cookies: { secure: true, baseUrlHttps: true, consistent: true },
	...over,
});

const browser = { origin: "https://control.example.com", secureContext: true, reachable: true };
const state = (items: ReturnType<typeof buildChecklist>, id: string) =>
	items.find((i) => i.id === id)?.state;

describe("web server checklist", () => {
	it("passes on a correctly configured https install", () => {
		const items = buildChecklist(info(), check(), browser);
		for (const id of [
			"dns",
			"install",
			"base-url",
			"cookies",
			"proxy",
			"gateway",
			"browser-https",
			"browser-origin",
			"browser-reach",
		]) {
			expect(state(items, id), id).toBe("pass");
		}
		expect(items.find((i) => i.id === "install")?.command).toBe(
			"sudo ./install.sh --domain control.example.com --email ops@example.com",
		);
		expect(items.find((i) => i.id === "firewall")?.state).toBe("pending");
	});

	it("flags an http install, an IP address, a name that does not resolve and a wrong address in the browser", () => {
		const items = buildChecklist(
			info({
				baseUrl: "http://10.0.0.5:4100",
				baseUrlHttps: false,
				secureCookies: false,
				trustProxy: false,
			}),
			check({
				base: { host: "10.0.0.5", kind: "literal", addresses: ["10.0.0.5"], error: null },
				gateway: { host: "gone.example.com", kind: "dns", addresses: [], error: "ENOTFOUND" },
				cookies: { secure: false, baseUrlHttps: false, consistent: true },
			}),
			{ origin: "http://localhost:4100", secureContext: false, reachable: false },
		);
		expect(state(items, "dns")).toBe("warn");
		expect(state(items, "base-url")).toBe("fail");
		expect(state(items, "cookies")).toBe("fail");
		expect(state(items, "gateway")).toBe("fail");
		expect(state(items, "browser-https")).toBe("warn");
		expect(state(items, "browser-origin")).toBe("fail");
		expect(state(items, "browser-reach")).toBe("fail");
	});

	it("waits for the self-check before judging server-side steps", () => {
		const items = buildChecklist(info(), undefined, { ...browser, reachable: null });
		expect(state(items, "dns")).toBe("pending");
		expect(state(items, "cookies")).toBe("pending");
		expect(state(items, "browser-reach")).toBe("pending");
	});
});

describe("web server helpers", () => {
	it("computes disk use and uptime", () => {
		expect(diskUsedRatio({ path: "/d", freeBytes: 25, totalBytes: 100, usage: [] })).toBe(0.75);
		expect(diskUsedRatio({ path: "/d", freeBytes: null, totalBytes: null, usage: [] })).toBeNull();
		expect(formatUptime(90)).toBe("1 min");
		expect(formatUptime(3 * 3600 + 120)).toBe("3 h 2 min");
		expect(formatUptime(2 * 86_400 + 3600)).toBe("2 d 1 h");
	});

	it("takes the file name from the header and never a path", () => {
		expect(
			downloadName('attachment; filename="platform-org_1-20261115T031700Z.dump.age"', "x"),
		).toBe("platform-org_1-20261115T031700Z.dump.age");
		expect(downloadName('attachment; filename="../../etc/passwd"', "fallback.age")).toBe(
			"fallback.age",
		);
		expect(downloadName(null, "fallback.age")).toBe("fallback.age");
	});

	it("says clearly when pg_dump is missing or too old", () => {
		const base = {
			serverMajor: 17,
			directory: "/data/backups/platform",
			files: [],
			running: false,
			limits: { maxBytes: 1, timeoutSec: 1 },
			recipient: null,
		};
		const schedule = {
			enabled: false,
			cron: "0 3 * * *",
			keep: 7,
			nextRunAt: null,
			lastRunAt: null,
			lastStatus: null,
			lastError: null,
			lastFile: null,
		};
		const missing = {
			...base,
			schedule,
			compatible: null,
			pgDump: {
				available: false as const,
				reason: "Platform backups are not available: pg_dump was not found",
			},
		} satisfies BackupStatus;
		expect(backupBanner(missing)).toEqual({ tone: "error", text: missing.pgDump.reason });
		const old = {
			...base,
			schedule,
			compatible: false,
			pgDump: { available: true as const, version: "15.4", major: 15 },
		} satisfies BackupStatus;
		expect(backupBanner(old).tone).toBe("error");
		const ok = {
			...old,
			compatible: true,
			pgDump: { available: true as const, version: "17.2", major: 17 },
		} satisfies BackupStatus;
		expect(backupBanner(ok).tone).toBe("ok");
	});
});
