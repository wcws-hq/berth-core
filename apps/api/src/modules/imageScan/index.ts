import type { Deps } from "../../deps";
import { ImageScanScheduler, type ImageScanSchedulerOptions } from "./scheduler";

export { serviceImageScanRouter } from "./router";
export { imageScanSummaries, imageScanView, markScanStale } from "./service";

/**
 * Start the weekly image scan for organizations that turned it on. Call once at startup; `await scheduler.stop()` on
 * shutdown.
 */
export function startImageScans(
	deps: Pick<Deps, "db">,
	options: Partial<ImageScanSchedulerOptions> = {},
): ImageScanScheduler {
	const scheduler = new ImageScanScheduler(deps, options);
	scheduler.start();
	return scheduler;
}
