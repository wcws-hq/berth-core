import type { Database } from "@wcws/db";
import { deploymentLog, enrollToken, session, verification, webhookDelivery } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { inArray, lt, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Config } from "../../config";

const log = getLogger("retention");

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Rows per delete statement: short transactions, no long table locks. */
const CHUNK = 5_000;
/** Statements per table per pass; the rest is taken on the next pass. */
const MAX_CHUNKS = 40;
/** Expired sessions, challenges and enrollment tokens are useless, but keep them a little for forensics. */
const EXPIRED_GRACE_MS = 7 * DAY_MS;

export type RetentionPolicy = Config["retention"];

export type RetentionResult = {
	deploymentLogLines: number;
	webhookDeliveries: number;
	sessions: number;
	verifications: number;
	enrollTokens: number;
};

type Target = { table: PgTable; id: PgColumn; when: PgColumn };

/** Delete rows where `when` is before `cutoff`, a chunk at a time, so one pass never blocks the table for long. */
async function deleteOlderThan(db: Database, target: Target, cutoff: Date): Promise<number> {
	let removed = 0;
	for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
		const old: SQL = lt(target.when, cutoff);
		const doomed = db.select({ id: target.id }).from(target.table).where(old).limit(CHUNK);
		const rows = await db
			.delete(target.table)
			.where(inArray(target.id, doomed))
			.returning({ id: target.id });
		removed += rows.length;
		if (rows.length < CHUNK) break;
	}
	return removed;
}

/**
 * One retention pass over the tables that would otherwise grow for ever. Audit is deliberately absent:
 * it is append-only and hash-chained by design (see docs/OPERATIONS.md for its growth and export).
 * Metrics, request logs, notification deliveries, schedule runs, backup runs, cleanup runs and uploads
 * are trimmed by their own jobs next to the code that writes them.
 */
export async function pruneRetained(
	db: Database,
	policy: RetentionPolicy,
	now: Date = new Date(),
): Promise<RetentionResult> {
	const before = (days: number) => new Date(now.getTime() - days * DAY_MS);
	const expired = new Date(now.getTime() - EXPIRED_GRACE_MS);
	const result: RetentionResult = {
		deploymentLogLines: 0,
		webhookDeliveries: 0,
		sessions: 0,
		verifications: 0,
		enrollTokens: 0,
	};
	if (policy.deploymentLogDays > 0) {
		result.deploymentLogLines = await deleteOlderThan(
			db,
			{ table: deploymentLog, id: deploymentLog.id, when: deploymentLog.ts },
			before(policy.deploymentLogDays),
		);
	}
	if (policy.webhookDeliveryDays > 0) {
		result.webhookDeliveries = await deleteOlderThan(
			db,
			{ table: webhookDelivery, id: webhookDelivery.id, when: webhookDelivery.receivedAt },
			before(policy.webhookDeliveryDays),
		);
	}
	result.sessions = await deleteOlderThan(
		db,
		{ table: session, id: session.id, when: session.expiresAt },
		expired,
	);
	result.verifications = await deleteOlderThan(
		db,
		{ table: verification, id: verification.id, when: verification.expiresAt },
		expired,
	);
	result.enrollTokens = await deleteOlderThan(
		db,
		{ table: enrollToken, id: enrollToken.id, when: enrollToken.expiresAt },
		expired,
	);
	return result;
}

/** Hourly retention job. `stop` waits for a pass in progress. */
export function startRetentionScheduler(
	db: Database,
	policy: RetentionPolicy,
	intervalMs = HOUR_MS,
): { stop(): Promise<void> } {
	let running: Promise<unknown> = Promise.resolve();
	const pass = () => {
		running = pruneRetained(db, policy).then(
			(r) => {
				if (Object.values(r).some((n) => n > 0)) log.info(r, "retention pass finished");
			},
			(err: unknown) => log.error({ err }, "retention pass failed"),
		);
	};
	pass();
	const timer = setInterval(pass, intervalMs);
	timer.unref();
	return {
		async stop() {
			clearInterval(timer);
			await running;
		},
	};
}
