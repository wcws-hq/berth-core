import type { Keyring } from "@wcws/crypto";
import type { Database, DbHandle } from "@wcws/db";
import type { Auth } from "./auth";
import type { Config } from "./config";
import type { DnsLookup } from "./dns-lookup";
import type { Readiness } from "./health";
import type { ApiModule } from "./module";
import type { RateLimiter } from "./rate-limit";
import type { StreamSlots } from "./stream-slots";

/** Everything the app needs, created once in main.ts (or by a test) and passed down explicitly. */
export type Deps = {
	config: Config;
	handle: DbHandle;
	db: Database;
	keyring: Keyring;
	auth: Auth;
	limiter: RateLimiter;
	/** Concurrent server-sent-event stream caps per user and organization. */
	streams: StreamSlots;
	/** Critical-loop checks and the draining flag behind /readyz. */
	readiness: Readiness;
	/** Mounted modules, used by system.health. */
	modules: readonly ApiModule[];
	/** Resolver of the domain check. Absent uses the machine's resolver; tests set a stub. */
	dns?: DnsLookup;
};
