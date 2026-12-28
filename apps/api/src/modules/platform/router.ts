import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getLogger } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import { z } from "zod";
import { audit, operatorProcedure, router } from "../../trpc";
import { findOrgKey } from "../backup/age";
import {
	deleteBackup,
	getSchedule,
	isBackupRunning,
	listBackups,
	platformBackupDir,
	recordRun,
	ScheduleInput,
	saveSchedule,
	writeLocalBackup,
} from "./backup";
import {
	DUMP_MAX_BYTES,
	DUMP_TIMEOUT_MS,
	findOnPath,
	NOT_AVAILABLE_MESSAGE,
	PG_DUMP_COMMAND,
} from "./dump";
import { collectInfo, runSelfCheck } from "./info";

const log = getLogger("platform");
const execFileAsync = promisify(execFile);

export type PgDumpStatus =
	| { available: true; version: string | null; major: number | null }
	| { available: false; reason: string };

/** `pg_dump (PostgreSQL) 17.2` to its version and major. A binary that cannot report one is still "available". */
async function pgDumpStatus(): Promise<PgDumpStatus> {
	const file = await findOnPath(PG_DUMP_COMMAND);
	if (!file) return { available: false, reason: NOT_AVAILABLE_MESSAGE };
	try {
		const { stdout } = await execFileAsync(file, ["--version"], {
			timeout: 5_000,
			env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
			maxBuffer: 4096,
		});
		const version = /(\d+)(?:\.(\d+))?/.exec(stdout)?.[0] ?? null;
		const major = version ? Number(version.split(".")[0]) : null;
		return { available: true, version, major };
	} catch (err) {
		log.warn({ err: err instanceof Error ? err.message : String(err) }, "pg_dump --version failed");
		return { available: true, version: null, major: null };
	}
}

const BackupName = z.object({ name: z.string().min(1).max(200) });
const RATE = { max: 3, windowSec: 600 };

export const platformRouter = router({
	/** Read-only facts about this installation: addresses, HTTPS, version, database, data directory, master key location. */
	info: operatorProcedure("platform", "read").query(({ ctx }) => collectInfo(ctx.deps)),

	/** Resolves the installation's own configured host names; takes no input, so it cannot be pointed anywhere else. */
	selfCheck: operatorProcedure("platform", "read")
		.meta({ rateLimit: { name: "platform.self_check", max: 20, windowSec: 60 } })
		.query(({ ctx }) => runSelfCheck(ctx.deps.config, ctx.headers)),

	backup: router({
		/** pg_dump availability, stored backups, the schedule and whether a dump is running. */
		status: operatorProcedure("platform", "backup").query(async ({ ctx }) => {
			const orgId = ctx.org.orgId;
			const [pgDump, files, schedule, serverMajor] = await Promise.all([
				pgDumpStatus(),
				listBackups(ctx.deps.config, orgId),
				getSchedule(ctx.deps.db, orgId),
				ctx.deps.handle.sql<
					{ n: number }[]
				>`select (current_setting('server_version_num')::int / 10000) as n`,
			]);
			const serverMajorVersion = serverMajor[0]?.n ?? null;
			return {
				pgDump,
				serverMajor: serverMajorVersion,
				/** pg_dump refuses to dump a server newer than itself; null when either version is unknown. */
				compatible:
					pgDump.available && pgDump.major !== null && serverMajorVersion !== null
						? pgDump.major >= serverMajorVersion
						: null,
				directory: platformBackupDir(ctx.deps.config),
				files,
				schedule,
				running: isBackupRunning(),
				limits: { maxBytes: DUMP_MAX_BYTES, timeoutSec: DUMP_TIMEOUT_MS / 1000 },
				/** The age public key the dumps are encrypted to; null before the organization's first backup. */
				recipient: (await findOrgKey(ctx.deps.db, orgId))?.recipient ?? null,
			};
		}),

		/** Write one encrypted dump to the data directory now. Returns at once; the outcome shows in `status`. */
		run: operatorProcedure("platform", "backup")
			.meta({ rateLimit: { name: "platform.backup_run", ...RATE } })
			.mutation(async ({ ctx }) => {
				if (isBackupRunning()) {
					throw new AppError(
						"CONFLICT",
						"A platform backup is already running. Try again when it has finished.",
					);
				}
				const orgId = ctx.org.orgId;
				const { db, keyring, config } = ctx.deps;
				const schedule = await getSchedule(db, orgId);
				await audit.record(ctx, {
					action: "platform.backup_run",
					resourceType: "platform",
					metadata: { trigger: "manual" },
				});
				void writeLocalBackup({ db, keyring, config }, orgId, schedule.keep).then(
					(file) =>
						recordRun(db, orgId, { status: "succeeded", error: null, file: file.name }, new Date()),
					(err: unknown) => {
						log.error({ err, orgId }, "manual platform backup failed");
						return recordRun(
							db,
							orgId,
							{
								status: "failed",
								error: (err instanceof Error ? err.message : "failed").slice(0, 500),
								file: null,
							},
							new Date(),
						);
					},
				);
				return { started: true };
			}),

		setSchedule: operatorProcedure("platform", "backup")
			.input(ScheduleInput)
			.mutation(async ({ ctx, input }) => {
				const saved = await saveSchedule(ctx.deps.db, ctx.org.orgId, input);
				await audit.record(ctx, {
					action: "platform.backup_schedule",
					resourceType: "platform",
					metadata: { enabled: saved.enabled, cron: saved.cron, keep: saved.keep },
				});
				return saved;
			}),

		delete: operatorProcedure("platform", "backup")
			.input(BackupName)
			.mutation(async ({ ctx, input }) => {
				await deleteBackup(ctx.deps.config, ctx.org.orgId, input.name);
				await audit.record(ctx, {
					action: "platform.backup_delete",
					resourceType: "platform",
					resourceName: input.name,
				});
				return { name: input.name };
			}),
	}),
});
