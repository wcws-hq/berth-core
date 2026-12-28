import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { scheduleRouter } from "./router";
import { type SchedulerOptions, ScheduleScheduler } from "./scheduler";
import { runtimeOf } from "./service";

export const module = defineModule({ name: "schedule", router: scheduleRouter });

/**
 * Start the cron runner for service schedules. Call once at startup after the gateway is installed;
 * `await scheduler.stop()` on shutdown. Safe to run on several API instances at once.
 */
export function startScheduleScheduler(
	deps: Deps,
	options: Partial<SchedulerOptions> = {},
): ScheduleScheduler {
	const scheduler = new ScheduleScheduler(runtimeOf({ deps }), options);
	scheduler.start();
	return scheduler;
}
