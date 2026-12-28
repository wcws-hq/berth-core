import { certificate, type Database } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, eq, lte, sql } from "drizzle-orm";
import { publishPlatformEvent } from "../../events";
import { dueExpiryWindow, EXPIRY_WINDOWS_DAYS } from "./parse";

const log = getLogger("certificate.monitor");
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type CertificateMonitorOptions = { intervalMs: number; now: () => Date };

/**
 * Announces certificates that are close to expiry on the platform event bus (`certificate.expiring`), once per
 * window in {@link EXPIRY_WINDOWS_DAYS}. The window is claimed with a conditional update, so several API
 * instances (or a restart) cannot announce the same window twice.
 */
export class CertificateMonitor {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly opts: CertificateMonitorOptions;

	constructor(
		private readonly db: Database,
		opts: Partial<CertificateMonitorOptions> = {},
	) {
		this.opts = { intervalMs: HOUR_MS, now: () => new Date(), ...opts };
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "certificate check failed"),
			);
		};
		run();
		this.timer = setInterval(run, this.opts.intervalMs);
		this.timer.unref();
	}

	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass over certificates inside the widest window. Returns how many events were published. */
	async tick(): Promise<number> {
		const now = this.opts.now();
		const horizon = new Date(now.getTime() + (EXPIRY_WINDOWS_DAYS[0] + 1) * DAY_MS);
		const rows = await this.db.select().from(certificate).where(lte(certificate.notAfter, horizon));
		let published = 0;
		for (const row of rows) {
			const daysLeft = Math.floor((row.notAfter.getTime() - now.getTime()) / DAY_MS);
			const window = dueExpiryWindow(daysLeft, row.expiryNoticeDays);
			if (window === null) continue;
			const claimed = await this.db
				.update(certificate)
				.set({ expiryNoticeDays: window, updatedAt: now })
				.where(
					and(
						eq(certificate.id, row.id),
						sql`${certificate.expiryNoticeDays} is not distinct from ${row.expiryNoticeDays}::integer`,
					),
				)
				.returning({ id: certificate.id });
			if (claimed.length === 0) continue;
			publishPlatformEvent({
				kind: "certificate.expiring",
				organizationId: row.organizationId,
				at: now.toISOString(),
				certificateId: row.id,
				daysLeft,
			});
			published++;
		}
		return published;
	}
}
