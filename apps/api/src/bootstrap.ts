import { loadKeyring } from "@wcws/crypto";
import { createDb, migrate, useAuditKeyring, waitForDb } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { createAuth, loadAuthSecret } from "./auth";
import { type Config, ConfigError } from "./config";
import type { Deps } from "./deps";
import { Readiness } from "./health";
import { modules } from "./modules";
import { RateLimiter } from "./rate-limit";
import { dataPermissionProblems } from "./startup-checks";
import { StreamSlots } from "./stream-slots";

const log = getLogger("bootstrap");

export type Runtime = { deps: Deps; close(): Promise<void> };

/**
 * Open the database, apply migrations, load the keyring and auth secret. Shared by main.ts and
 * the integration tests so both exercise the same startup path.
 */
export async function createRuntime(config: Config): Promise<Runtime> {
	const problems = dataPermissionProblems(config);
	if (problems.length > 0) {
		if (config.production) {
			throw new ConfigError(
				`refusing to start with insecure data permissions: ${problems.join("; ")}`,
			);
		}
		for (const problem of problems) log.warn(problem);
	}
	const keyring = loadKeyring({ dir: config.paths.keys, envKey: config.secretKey });
	// From here on the audit chain is keyed with a key derived from the master key, which is not in the database.
	useAuditKeyring(keyring);
	const handle = createDb(config.databaseUrl, {
		max: config.db.poolMax,
		statementTimeoutMs: config.db.statementTimeoutMs,
		idleTimeoutSec: config.db.idleTimeoutSec,
		connectTimeoutSec: config.db.connectTimeoutSec,
		applicationName: "wcws-api",
	});
	try {
		await waitForDb(handle, config.databaseUrl, {
			timeoutMs: config.db.startupWaitMs,
			onRetry: ({ attempt, delayMs, error }) =>
				log.warn(
					{ attempt, retryInMs: delayMs, err: error },
					"database not reachable yet, retrying",
				),
		});
		await migrate(config.databaseUrl, {
			...(config.migrationsDir ? { migrationsFolder: config.migrationsDir } : {}),
			onWaitForLock: () => log.info("another instance is applying migrations, waiting for it"),
		});
		const auth = createAuth({
			config,
			db: handle.db,
			keyring,
			secret: loadAuthSecret(config.paths.keys),
		});
		const deps: Deps = {
			config,
			handle,
			db: handle.db,
			keyring,
			auth,
			limiter: new RateLimiter(),
			streams: new StreamSlots(config.limits.streamsPerUser, config.limits.streamsPerOrg),
			readiness: new Readiness(),
			modules,
		};
		return { deps, close: () => handle.close() };
	} catch (err) {
		await handle.close();
		throw err;
	}
}
