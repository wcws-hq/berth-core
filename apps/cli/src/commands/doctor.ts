import { statSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { CryptoError } from "@wcws/crypto";
import { type CliSettings, openKeyring, requireDatabaseUrl, withDb } from "../context";
import type { Io } from "../io";

type CheckStatus = "ok" | "warn" | "fail";
type Check = { name: string; status: CheckStatus; detail: string };

function modeOf(path: string): number | null {
	try {
		return statSync(path).mode & 0o777;
	} catch {
		return null;
	}
}

/** Resolves true when something accepts TCP connections on the address. */
function portInUse(host: string, port: number, timeoutMs = 800): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect({ host, port });
		const done = (result: boolean) => {
			socket.destroy();
			resolve(result);
		};
		socket.setTimeout(timeoutMs, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

/** Asks the API on the port doctor just probed, not the public URL (behind a proxy that URL may not be reachable from here). */
async function apiHealth(port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
			signal: AbortSignal.timeout(1500),
		});
		return res.ok && ((await res.json()) as { status?: string }).status === "ok";
	} catch {
		return false;
	}
}

async function checkKeyring(s: CliSettings): Promise<Check[]> {
	const out: Check[] = [];
	try {
		const keyring = openKeyring(s);
		const probe = keyring.decrypt(keyring.encrypt("doctor", "doctor.probe"), "doctor.probe");
		out.push({
			name: "keyring",
			status: probe === "doctor" ? "ok" : "fail",
			detail: `master key version ${keyring.currentVersion} (${s.envKey ? "from WCWS_SECRET_KEY" : "key file"})`,
		});
	} catch (e) {
		out.push({
			name: "keyring",
			status: "fail",
			detail: e instanceof CryptoError || e instanceof Error ? e.message : "unreadable",
		});
		return out;
	}
	if (!s.envKey) {
		const file = join(s.keysDir, "master.keys.json");
		const mode = modeOf(file);
		out.push({
			name: "key file mode",
			status: mode === 0o600 ? "ok" : "fail",
			detail: mode === null ? `${file} missing` : `${file} is ${mode.toString(8)}, expected 600`,
		});
	}
	return out;
}

async function checkDatabase(s: CliSettings): Promise<Check[]> {
	try {
		requireDatabaseUrl(s);
		return await withDb(s, async ({ sql }) => {
			const [version] = await sql<{ v: string }[]>`select current_setting('server_version') as v`;
			const applied = await sql<
				{ n: number }[]
			>`select count(*)::int as n from drizzle.__drizzle_migrations`.catch(() => null);
			return [
				{
					name: "database",
					status: "ok" as const,
					detail: `postgres ${version?.v ?? "?"} reachable`,
				},
				{
					name: "migrations",
					status: applied && (applied[0]?.n ?? 0) > 0 ? ("ok" as const) : ("warn" as const),
					detail: applied
						? `${applied[0]?.n ?? 0} applied`
						: "none applied yet (the API migrates on start)",
				},
			];
		});
	} catch (e) {
		return [
			{ name: "database", status: "fail", detail: e instanceof Error ? e.message : "unreachable" },
		];
	}
}

async function checkPorts(s: CliSettings): Promise<Check[]> {
	const out: Check[] = [];
	const apiBusy = await portInUse("127.0.0.1", s.apiPort);
	if (!apiBusy)
		out.push({ name: `port ${s.apiPort}`, status: "ok", detail: "free (API not running)" });
	else if (await apiHealth(s.apiPort))
		out.push({ name: `port ${s.apiPort}`, status: "ok", detail: "wcws api is running" });
	else
		out.push({
			name: `port ${s.apiPort}`,
			status: "fail",
			detail: "in use by something that is not the wcws api",
		});

	const gateway = new URL(s.gatewayUrl);
	const gatewayPort = Number(gateway.port || 443);
	out.push({
		name: `port ${gatewayPort}`,
		status: "ok",
		detail: (await portInUse(gateway.hostname, gatewayPort))
			? "in use (agent gateway running?)"
			: "free",
	});
	if (s.databaseUrl) {
		const db = new URL(s.databaseUrl);
		const dbPort = Number(db.port || 5432);
		const reachable = await portInUse(db.hostname, dbPort);
		out.push({
			name: `port ${dbPort}`,
			status: reachable ? "ok" : "fail",
			detail: reachable ? "database listening" : "nothing listening",
		});
	}
	return out;
}

async function runChecks(s: CliSettings): Promise<Check[]> {
	const dirMode = modeOf(s.keysDir);
	const dataCheck: Check = {
		name: "data dir",
		status: "ok",
		detail:
			dirMode !== null && dirMode & 0o077
				? `${s.dataDir} (keys dir is ${dirMode.toString(8)}; expected 700)`
				: s.dataDir,
	};
	if (dirMode !== null && dirMode & 0o077) dataCheck.status = "warn";
	return [
		dataCheck,
		...(await checkKeyring(s)),
		...(await checkDatabase(s)),
		...(await checkPorts(s)),
	];
}

export async function doctor(s: CliSettings, io: Io): Promise<number> {
	const checks = await runChecks(s);
	const width = Math.max(...checks.map((c) => c.name.length));
	for (const c of checks) io.out(`${c.status.padEnd(4)}  ${c.name.padEnd(width)}  ${c.detail}`);
	const failed = checks.filter((c) => c.status === "fail").length;
	io.out(failed === 0 ? "all checks passed" : `${failed} check(s) failed`);
	return failed === 0 ? 0 : 1;
}
