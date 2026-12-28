import { AppError } from "@wcws/shared";
import { Cron } from "croner";

/** Backups are heavy; anything that can fire more often than this is refused. */
export const MIN_INTERVAL_MS = 5 * 60_000;
const SAMPLED_RUNS = 48;

/**
 * Standard five-field cron (minute hour day month weekday) or an `@daily` style alias, evaluated in
 * UTC. Six- and seven-field forms (seconds, years) are not accepted.
 */
function compile(expression: string): Cron {
	const trimmed = expression.trim();
	if (!trimmed.startsWith("@") && trimmed.split(/\s+/).length !== 5) {
		throw new AppError(
			"BAD_REQUEST",
			"Use a five-field cron expression: minute hour day-of-month month day-of-week (UTC).",
		);
	}
	try {
		return new Cron(trimmed, { timezone: "UTC", paused: true });
	} catch {
		throw new AppError("BAD_REQUEST", "That is not a valid cron expression.");
	}
}

export type CronLimits = {
	/** Anything that can fire more often than this is refused. */
	minIntervalMs: number;
	/** Said in the refusal: "<noun> cannot be scheduled more often than every N minutes." */
	noun: string;
};

const BACKUP_CRON_LIMITS: CronLimits = { minIntervalMs: MIN_INTERVAL_MS, noun: "Backups" };

/** Validate an expression and return it normalised. Throws BAD_REQUEST for bad or too frequent schedules. */
export function validateCron(
	expression: string,
	from = new Date(),
	limits: CronLimits = BACKUP_CRON_LIMITS,
): string {
	const cron = compile(expression);
	const runs = cron.nextRuns(SAMPLED_RUNS, from);
	if (runs.length === 0) {
		throw new AppError("BAD_REQUEST", "That cron expression never fires.");
	}
	for (let i = 1; i < runs.length; i++) {
		const gap = (runs[i]?.getTime() ?? 0) - (runs[i - 1]?.getTime() ?? 0);
		if (gap < limits.minIntervalMs) {
			const minutes = Math.round(limits.minIntervalMs / 60_000);
			throw new AppError(
				"BAD_REQUEST",
				`${limits.noun} cannot be scheduled more often than every ${minutes === 1 ? "minute" : `${minutes} minutes`}.`,
			);
		}
	}
	return expression.trim();
}

/** Next firing strictly after `after`, or null when the expression has no further occurrence. */
export function nextRunAfter(expression: string, after: Date): Date | null {
	return compile(expression).nextRun(after);
}
