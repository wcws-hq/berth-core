import { lookup } from "node:dns/promises";
import { readdir, stat, statfs } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { pingDb } from "@wcws/db";
import pkg from "../../../package.json" with { type: "json" };
import type { Config } from "../../config";
import type { Deps } from "../../deps";

const DB_PROBE_TIMEOUT_MS = 3_000;
const DNS_TIMEOUT_MS = 3_000;
/** Directory walks stop here, so a data directory with millions of files cannot stall the request. */
const MAX_WALK_ENTRIES = 20_000;
const MAX_WALK_MS = 2_000;

function isLoopbackHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, "");
	return (
		h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h)
	);
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
	return Promise.race([work, promise]).finally(() => clearTimeout(timer));
}

type DirUsage = { name: string; bytes: number; files: number; truncated: boolean };

/** Bytes under `dir`, counting regular files only and never following links. Bounded in entries and time. */
async function directoryUsage(dir: string, name: string): Promise<DirUsage> {
	const deadline = Date.now() + MAX_WALK_MS;
	let bytes = 0;
	let files = 0;
	let entries = 0;
	let truncated = false;
	const pending = [dir];
	while (pending.length > 0 && !truncated) {
		const current = pending.pop() as string;
		const children = await readdir(current, { withFileTypes: true }).catch(() => []);
		for (const child of children) {
			if (++entries > MAX_WALK_ENTRIES || Date.now() > deadline) {
				truncated = true;
				break;
			}
			const path = join(current, child.name);
			if (child.isDirectory()) pending.push(path);
			else if (child.isFile()) {
				files++;
				bytes += (await stat(path).catch(() => null))?.size ?? 0;
			}
		}
	}
	return { name, bytes, files, truncated };
}

export type PlatformInfo = {
	version: string;
	nodeVersion: string;
	uptimeSec: number;
	baseUrl: string;
	baseUrlHttps: boolean;
	baseHost: string;
	gatewayUrl: string;
	gatewayHost: string;
	secureCookies: boolean;
	trustProxy: boolean;
	bind: string;
	port: number;
	/** The API only listens on loopback (nothing outside this machine can reach it without a proxy). */
	loopbackBind: boolean;
	database: {
		ok: boolean;
		latencyMs: number | null;
		serverVersion: string | null;
		error: string | null;
	};
	dataDir: {
		path: string;
		freeBytes: number | null;
		totalBytes: number | null;
		usage: DirUsage[];
	};
	masterKey: { source: "environment" | "file"; path: string | null };
};

async function databaseHealth(deps: Deps): Promise<PlatformInfo["database"]> {
	const started = performance.now();
	try {
		await withTimeout(pingDb(deps.handle), DB_PROBE_TIMEOUT_MS, "database probe");
		const latencyMs = Math.round(performance.now() - started);
		const rows = await withTimeout(
			deps.handle.sql<{ v: string }[]>`select current_setting('server_version') as v`,
			DB_PROBE_TIMEOUT_MS,
			"database version",
		);
		const version = rows[0]?.v ?? null;
		return { ok: true, latencyMs, serverVersion: version, error: null };
	} catch (err) {
		return {
			ok: false,
			latencyMs: null,
			serverVersion: null,
			error: err instanceof Error ? err.message : "failed",
		};
	}
}

/** Everything the Web Server page shows about this installation. Nothing secret: no keys, no passwords, no URLs with credentials. */
export async function collectInfo(deps: Deps): Promise<PlatformInfo> {
	const { config } = deps;
	const base = new URL(config.baseUrl);
	const gateway = new URL(config.gatewayUrl);
	const fsInfo = await statfs(config.dataDir).catch(() => null);
	const subdirs = [
		["keys", config.paths.keys],
		["logs", config.paths.logs],
		["uploads", config.paths.uploads],
		["dumps", config.paths.dumps],
		["backups", join(config.dataDir, "backups")],
	] as const;
	return {
		version: pkg.version,
		nodeVersion: process.version,
		uptimeSec: Math.round(process.uptime()),
		baseUrl: config.baseUrl,
		baseUrlHttps: base.protocol === "https:",
		baseHost: base.hostname,
		gatewayUrl: config.gatewayUrl,
		gatewayHost: gateway.hostname,
		secureCookies: config.secureCookies,
		trustProxy: config.trustProxy,
		bind: config.bind,
		port: config.port,
		loopbackBind: isLoopbackHost(config.bind),
		database: await databaseHealth(deps),
		dataDir: {
			path: config.dataDir,
			freeBytes: fsInfo ? fsInfo.bavail * fsInfo.bsize : null,
			totalBytes: fsInfo ? fsInfo.blocks * fsInfo.bsize : null,
			usage: await Promise.all(subdirs.map(([name, dir]) => directoryUsage(dir, name))),
		},
		masterKey: config.secretKey
			? { source: "environment", path: null }
			: { source: "file", path: join(config.paths.keys, "master.keys.json") },
	};
}

type NameCheck =
	| { host: string; kind: "literal"; addresses: string[]; error: null }
	| { host: string; kind: "dns"; addresses: string[]; error: string | null };

/**
 * Resolve one of this installation's own configured host names. Only values from the server's configuration are
 * ever looked up, never anything a caller sends, so this cannot be used to probe other names or networks.
 */
async function resolveConfigured(host: string): Promise<NameCheck> {
	const bare = host.replace(/^\[|\]$/g, "");
	if (isIP(bare) !== 0) return { host, kind: "literal", addresses: [bare], error: null };
	if (isLoopbackHost(bare))
		return {
			host,
			kind: "dns",
			addresses: [],
			error: "loopback name, resolved by the machine itself",
		};
	try {
		const found = await withTimeout(lookup(bare, { all: true }), DNS_TIMEOUT_MS, "lookup");
		return {
			host,
			kind: "dns",
			addresses: [...new Set(found.map((a) => a.address))].slice(0, 8),
			error: null,
		};
	} catch (err) {
		return {
			host,
			kind: "dns",
			addresses: [],
			error: err instanceof Error ? err.message : "lookup failed",
		};
	}
}

export type SelfCheck = {
	base: NameCheck;
	gateway: NameCheck;
	/** What this very request looked like, so the page can tell whether the proxy in front is configured. */
	request: {
		/** `https` or `http` as the proxy reported it (only trusted when WCWS_TRUST_PROXY is on); null without a proxy header. */
		forwardedProto: string | null;
		host: string | null;
		/** The Host header names the configured base URL host. */
		hostMatchesBaseUrl: boolean | null;
	};
	cookies: { secure: boolean; baseUrlHttps: boolean; consistent: boolean };
};

export async function runSelfCheck(
	config: Pick<Config, "baseUrl" | "gatewayUrl" | "secureCookies" | "trustProxy">,
	headers: Headers,
): Promise<SelfCheck> {
	const base = new URL(config.baseUrl);
	const gateway = new URL(config.gatewayUrl);
	const [baseCheck, gatewayCheck] = await Promise.all([
		resolveConfigured(base.hostname),
		resolveConfigured(gateway.hostname),
	]);
	const forwarded = config.trustProxy
		? (headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? null)
		: null;
	const host = headers.get("host");
	return {
		base: baseCheck,
		gateway: gatewayCheck,
		request: {
			forwardedProto: forwarded === "https" || forwarded === "http" ? forwarded : null,
			host,
			hostMatchesBaseUrl: host === null ? null : host.toLowerCase() === base.host.toLowerCase(),
		},
		cookies: {
			secure: config.secureCookies,
			baseUrlHttps: base.protocol === "https:",
			consistent: config.secureCookies === (base.protocol === "https:"),
		},
	};
}
