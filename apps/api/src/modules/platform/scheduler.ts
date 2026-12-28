import { appendAudit, instanceSetting, organization } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Deps } from "../../deps";
import { nextRunAfter } from "../backup/cron";
import {
	getSchedule,
	type PlatformBackupDeps,
	recordRun,
	SCHEDULE_KEY,
	writeLocalBackup,
} from "./backup";

const log = getLogger("platform.backup");

export type PlatformSchedulerOptions = {
	/** How often to look for due schedules. */
	tickMs: number;
	/** Schedules claimed per tick. */
	batch: number;
	now: () => Date;
	/** Replaces the dump runner and PATH (tests). */
	backup: Pick<PlatformBackupDeps, "run" | "pathVar" | "maxBytes" | "timeoutMs">;
};

const DEFAULT_OPTIONS: PlatformSchedulerOptions = {
	tickMs: 60_000,
	batch: 5,
	now: () => new Date(),
	backup: {},
};

type Claimed = { organizationId: string; keep: number };

/**
 * Runs the scheduled local platform backups. Same pattern as the backup scheduler: each tick takes a try-advisory
 * lock in one transaction, so of any number of API instances exactly one claims work; the claim (`nextRunAt`
 * moved forward, an audit entry) commits before the dump starts, so a due schedule never runs twice, and the
 * schedule lives in the database, which is what makes it resume after a restart. A run missed while the control
 * plane was down simply runs once when it comes back.
 */
export class PlatformBackupScheduler {
	private timer: NodeJS.Timeout | undefined;
	private ticking: Promise<unknown> = Promise.resolve();
	private readonly opts: PlatformSchedulerOptions;

	constructor(
		private readonly deps: Pick<Deps, "db" | "keyring" | "config">,
		opts: Partial<PlatformSchedulerOptions> = {},
	) {
		this.opts = { ...DEFAULT_OPTIONS, ...opts };
	}

	start(): void {
		if (this.timer) return;
		const run = () => {
			this.ticking = this.tick().catch((err: unknown) =>
				log.error({ err }, "platform backup scheduler tick failed"),
			);
		};
		run();
		this.timer = setInterval(run, this.opts.tickMs);
		this.timer.unref();
	}

	/** Stop ticking and wait for the tick in progress, including a dump that is running. */
	async stop(): Promise<void> {
		clearInterval(this.timer);
		this.timer = undefined;
		await this.ticking;
	}

	/** One pass. Returns how many backups this instance ran. */
	async tick(): Promise<number> {
		const now = this.opts.now();
		const claimed = await this.deps.db.transaction(async (tx): Promise<Claimed[]> => {
			const lock = await tx.execute<{ ok: boolean }>(
				sql`select pg_try_advisory_xact_lock(hashtext('wcws.platform.backup.scheduler')) as ok`,
			);
			if (!lock[0]?.ok) return [];
			const due = await tx
				.select({ organizationId: instanceSetting.organizationId, value: instanceSetting.value })
				.from(instanceSetting)
				.where(
					and(
						eq(instanceSetting.key, SCHEDULE_KEY),
						sql`${instanceSetting.organizationId} is not null`,
						// A dump holds every tenant's rows, so only the operator organization's schedule may run it.
						sql`exists (select 1 from ${organization} where ${organization.id} = ${instanceSetting.organizationId} and ${organization.isOperator})`,
						sql`(${instanceSetting.value}->>'enabled')::boolean`,
						sql`(${instanceSetting.value}->>'nextRunAt')::timestamptz <= ${now.toISOString()}::timestamptz`,
					),
				)
				.orderBy(asc(sql`(${instanceSetting.value}->>'nextRunAt')::timestamptz`))
				.limit(this.opts.batch)
				.for("update", { skipLocked: true });
			const started: Claimed[] = [];
			for (const row of due) {
				if (row.organizationId === null) continue;
				const schedule = await getSchedule(tx, row.organizationId);
				const next = nextRunAfter(schedule.cron, now);
				await tx
					.update(instanceSetting)
					.set({
						value: { ...schedule, nextRunAt: next?.toISOString() ?? null, enabled: next !== null },
						updatedAt: now,
					})
					.where(
						and(
							eq(instanceSetting.organizationId, row.organizationId),
							eq(instanceSetting.key, SCHEDULE_KEY),
						),
					);
				await appendAudit(tx, {
					organizationId: row.organizationId,
					actorType: "system",
					actorLabel: "platform-backup-scheduler",
					action: "platform.backup_run",
					resourceType: "platform",
					metadata: { trigger: "schedule", cron: schedule.cron },
				});
				started.push({ organizationId: row.organizationId, keep: schedule.keep });
			}
			return started;
		});
		for (const run of claimed) await this.run(run, now);
		return claimed.length;
	}

	private async run(run: Claimed, now: Date): Promise<void> {
		const { db, keyring, config } = this.deps;
		try {
			const file = await writeLocalBackup(
				{ db, keyring, config, now: this.opts.now, ...this.opts.backup },
				run.organizationId,
				run.keep,
			);
			await recordRun(
				db,
				run.organizationId,
				{ status: "succeeded", error: null, file: file.name },
				now,
			);
			log.info(
				{ orgId: run.organizationId, file: file.name, bytes: file.sizeBytes },
				"platform backup written",
			);
		} catch (err) {
			const message = err instanceof Error ? err.message : "failed";
			log.error({ err, orgId: run.organizationId }, "scheduled platform backup failed");
			await recordRun(
				db,
				run.organizationId,
				{ status: "failed", error: message.slice(0, 500), file: null },
				now,
			).catch((e: unknown) => log.error({ err: e }, "recording a platform backup failure failed"));
		}
	}
}
