import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { notificationRouter } from "./router";
import { type NotificationOptions, NotificationRuntime } from "./runtime";

export const module = defineModule({ name: "notification", router: notificationRouter });

/**
 * Start the notification pipeline: platform events to rules to deliveries, with the retrying delivery worker.
 * Call once at startup; `await runtime.stop()` on shutdown. Safe to run on several API instances at once.
 */
export function startNotifications(
	deps: Deps,
	options: Partial<NotificationOptions> = {},
): NotificationRuntime {
	const runtime = new NotificationRuntime(deps, options);
	runtime.start();
	return runtime;
}
