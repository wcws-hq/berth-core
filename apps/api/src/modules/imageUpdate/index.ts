import type { Deps } from "../../deps";
import { ImageUpdateScheduler, type ImageUpdateSchedulerOptions } from "./scheduler";

export { serviceImageUpdateRouter } from "./router";
export { imageUpdateViews, recheckAfterDeploy } from "./service";

/**
 * Start the daily image update check. Call once at startup; `await scheduler.stop()` on shutdown. A failed check is
 * stored as the service's answer and shown on its page; it never stops the control plane.
 */
export function startImageUpdates(
	deps: Pick<Deps, "db" | "keyring">,
	options: Partial<ImageUpdateSchedulerOptions> = {},
): ImageUpdateScheduler {
	const scheduler = new ImageUpdateScheduler(deps, options);
	scheduler.start();
	return scheduler;
}
