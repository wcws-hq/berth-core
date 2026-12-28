import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Keyring, loadKeyring } from "@wcws/crypto";
import {
	createDb,
	type DbHandle,
	resolveDatabaseUrl,
	resolveDataDir,
	useAuditKeyring,
} from "@wcws/db";
import type { CliEnv } from "./io";

export type CliSettings = {
	dataDir: string;
	keysDir: string;
	baseUrl: string;
	gatewayUrl: string;
	apiPort: number;
	databaseUrl: string | undefined;
	envKey: string | undefined;
};

export function readSettings(env: CliEnv): CliSettings {
	const dataDir = resolveDataDir(env);
	const baseUrl = new URL(env.WCWS_BASE_URL ?? "http://127.0.0.1:4100").origin;
	return {
		dataDir,
		keysDir: join(dataDir, "keys"),
		baseUrl,
		gatewayUrl: env.WCWS_GATEWAY_URL ?? "https://127.0.0.1:4443",
		apiPort: Number(env.WCWS_PORT ?? 4100),
		databaseUrl: resolveDatabaseUrl(env, dataDir),
		envKey: env.WCWS_SECRET_KEY || undefined,
	};
}

export class CliError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CliError";
	}
}

export function requireDatabaseUrl(s: CliSettings): string {
	if (!s.databaseUrl) {
		throw new CliError(
			"DATABASE_URL is not set and data/.env has none. Run scripts/db-up.sh or set DATABASE_URL.",
		);
	}
	return s.databaseUrl;
}

export async function withDb<T>(s: CliSettings, fn: (handle: DbHandle) => Promise<T>): Promise<T> {
	const handle = createDb(requireDatabaseUrl(s), { max: 2 });
	// Audit entries written from here (a reset, a token) join the keyed chain. An existing key is used, a missing one is
	// never created just for this: a CLI pointed at the wrong folder must not start a chain of its own.
	useAuditKeyring(
		s.envKey || existsSync(join(s.keysDir, "master.keys.json")) ? openKeyring(s) : null,
	);
	try {
		return await fn(handle);
	} finally {
		useAuditKeyring(null);
		await handle.close();
	}
}

export function openKeyring(s: CliSettings): Keyring {
	return loadKeyring({ dir: s.keysDir, envKey: s.envKey });
}
