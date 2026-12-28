import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { uptimeRouter } from "./router";
import { runtimeOf } from "./runtime";
import { UptimeScheduler, type UptimeSchedulerOptions } from "./scheduler";

export { mountStatusRoutes } from "./public";

export const module = defineModule({ name: "uptime", router: uptimeRouter });

/**
 * Start the uptime check scheduler. Call once at startup after the gateway is installed; `await scheduler.stop()` on
 * shutdown. Safe to run on several API instances at once.
 */
export function startUptime(
	deps: Deps,
	options: Partial<UptimeSchedulerOptions> = {},
): UptimeScheduler {
	const scheduler = new UptimeScheduler(runtimeOf(deps), options);
	scheduler.start();
	return scheduler;
}
