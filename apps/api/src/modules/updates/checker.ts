import { getLogger } from "@wcws/logger";
import { checkForUpdate, lastCheckedAt, loadSettings, type UpdateDeps } from "./service";

const log = getLogger("updates.checker");
const HOUR_MS = 3_600_000;
const CHECK_EVERY_MS = 6 * HOUR_MS;

export type UpdateCheckerOptions = {
	/** How often to look whether a check is due. */
	intervalMs: number;
	/** First look after start, so a restart loop does not hammer the release server. */
	firstDelayMs: number;
	/** A check runs when the last one (successful or not) is older than this. */
	dueAfterMs: number;
	now: () => Date;
};

export type CheckerTick = "skipped" | "checked" | "failed";

/**
 * The automatic daily check (Settings > Updates, "Check automatically"). It does the same verified fetch as
 * "Check now" and announces a newer release on the notification bus once per version.
 */
export class UpdateChecker {
	private timer: NodeJS.Timeout | undefined;
	private first: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly opts: UpdateCheckerOptions;

	constructor(
		private readonly deps: UpdateDeps,
		opts: Partial<UpdateCheckerOptions> = {},
	) {
		this.opts = {
			intervalMs: HOUR_MS,
			firstDelayMs: 60_000,
			dueAfterMs: CHECK_EVERY_MS,
			now: () => new Date(),
			...opts,
		};
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) => log.error({ err }, "update check failed"));
		};
		this.first = setTimeout(run, this.opts.firstDelayMs);
		this.timer = setInterval(run, this.opts.intervalMs);
		this.first.unref();
		this.timer.unref();
	}

	async stop(): Promise<void> {
		clearTimeout(this.first);
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One look: check when automatic checks are on, a URL is configured and the last check is old enough. */
	async tick(): Promise<CheckerTick> {
		const settings = await loadSettings(this.deps);
		if (!settings.autoCheck || !settings.manifestUrl) return "skipped";
		const last = await lastCheckedAt(this.deps);
		const now = this.opts.now();
		if (last && now.getTime() - last.getTime() < this.opts.dueAfterMs) return "skipped";
		try {
			await checkForUpdate(this.deps, () => now);
			return "checked";
		} catch (err) {
			log.warn(
				{ err: err instanceof Error ? err.message : String(err) },
				"scheduled update check failed",
			);
			return "failed";
		}
	}
}
