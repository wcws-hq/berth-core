import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { platformRouter } from "./router";
import { PlatformBackupScheduler, type PlatformSchedulerOptions } from "./scheduler";

export const module = defineModule({ name: "platform", router: platformRouter });

/**
 * Start the cron runner for scheduled platform backups. Call once at startup; `await scheduler.stop()` on
 * shutdown. Safe to run on several API instances at once.
 */
export function startPlatformBackupScheduler(
	deps: Pick<Deps, "db" | "keyring" | "config">,
	options: Partial<PlatformSchedulerOptions> = {},
): PlatformBackupScheduler {
	const scheduler = new PlatformBackupScheduler(deps, options);
	scheduler.start();
	return scheduler;
}
