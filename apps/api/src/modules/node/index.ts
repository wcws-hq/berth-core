import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { runtimeOf } from "./cleanup";
import { CleanupScheduler, type CleanupSchedulerOptions } from "./cleanup-scheduler";
import { nodeRouter } from "./router";

export const module = defineModule({ name: "node", router: nodeRouter });

/**
 * Start the cron runner for per-node cleanups. Call once at startup after the gateway is installed;
 * `await scheduler.stop()` on shutdown. Safe to run on several API instances at once.
 */
export function startCleanupScheduler(
	deps: Deps,
	options: Partial<CleanupSchedulerOptions> = {},
): CleanupScheduler {
	const scheduler = new CleanupScheduler(runtimeOf({ deps }), options);
	scheduler.start();
	return scheduler;
}
