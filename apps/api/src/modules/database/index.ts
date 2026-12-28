import { getLogger } from "@wcws/logger";
import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { startDumpCleanup } from "./dump-store";
import { failInterruptedImports, stopRuns } from "./import-run";
import { databaseRouter } from "./router";

export const module = defineModule({ name: "database", router: databaseRouter });

export { DUMP_UPLOAD_PREFIX, mountDumpRoutes } from "./dump-http";

const log = getLogger("database.import");

/**
 * Fails the imports a previous process left running and starts the hourly cleanup of uploaded dump files, then
 * returns the handle that stops both on shutdown (each import records its end before the database closes). Call
 * once at startup, before requests are served.
 */
export async function startDatabaseImports(
	deps: Pick<Deps, "db" | "config">,
): Promise<{ stop(): Promise<void> }> {
	const failed = await failInterruptedImports(deps.db);
	if (failed > 0)
		log.warn({ failed }, "marked database imports interrupted by a restart as failed");
	const cleanup = startDumpCleanup(deps.db, deps.config);
	return {
		async stop() {
			await stopRuns();
			await cleanup.stop();
		},
	};
}
