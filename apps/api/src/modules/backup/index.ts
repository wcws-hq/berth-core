import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { backupRouter } from "./router";
import { BackupScheduler, type SchedulerOptions } from "./scheduler";
import { runtimeOf } from "./service";

export const module = defineModule({ name: "backup", router: backupRouter });

/**
 * Start the cron runner for backup schedules. Call once at startup after the gateway is installed;
 * `await scheduler.stop()` on shutdown. Safe to run on several API instances at once.
 */
export function startBackupScheduler(
	deps: Deps,
	options: Partial<SchedulerOptions> = {},
): BackupScheduler {
	const scheduler = new BackupScheduler(runtimeOf({ deps }), options);
	scheduler.start();
	return scheduler;
}
