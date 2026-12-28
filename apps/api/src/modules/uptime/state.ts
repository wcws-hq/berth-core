import type { CheckStreaks } from "@wcws/db";
import type { UptimeState } from "@wcws/shared";

/** Consecutive good answers a down check needs before it is called up again. */
const RECOVERY_SUCCESSES = 2;
/** Consecutive slow (but correct) answers that make an up check degraded. */
const SLOW_CONFIRM = 3;
/** Consecutive fast answers that make a degraded check up again. */
const FAST_RECOVER = 3;
/** While a failure is being confirmed or a recovery is being confirmed, look again this soon. */
export const CONFIRM_DELAY_SEC = 10;

const STREAK_CAP = 10_000;

export const EMPTY_STREAKS: CheckStreaks = { fail: 0, ok: 0, slow: 0, fast: 0 };

export type RunOutcome = {
	/** The target answered as the check expects. */
	ok: boolean;
	/** It answered correctly but slower than the check's threshold. */
	slow: boolean;
};

export type StateDecision = {
	state: UptimeState;
	streaks: CheckStreaks;
	changed: boolean;
	/** Still deciding: a failure not yet confirmed, or a recovery not yet confirmed. Look again soon. */
	confirming: boolean;
};

const bump = (n: number): number => Math.min(n + 1, STREAK_CAP);

/**
 * The state machine behind a check's confirmed state, with hysteresis so one bad answer neither raises an alarm nor
 * ends one:
 *  - down needs `retries + 1` failures in a row (the first is the failure, the rest are the retries);
 *  - down is left only after RECOVERY_SUCCESSES good answers in a row;
 *  - up becomes degraded after SLOW_CONFIRM slow answers in a row, and degraded becomes up after FAST_RECOVER fast ones;
 *  - an unknown check takes its first good answer as up.
 * Pure: the caller stores the result.
 */
export function nextCheckState(
	prev: { state: UptimeState; streaks: CheckStreaks },
	outcome: RunOutcome,
	retries: number,
): StateDecision {
	const s = prev.streaks;
	const streaks: CheckStreaks = outcome.ok
		? {
				fail: 0,
				ok: bump(s.ok),
				slow: outcome.slow ? bump(s.slow) : 0,
				fast: outcome.slow ? 0 : bump(s.fast),
			}
		: { fail: bump(s.fail), ok: 0, slow: 0, fast: 0 };

	let state = prev.state;
	if (!outcome.ok) {
		if (streaks.fail > retries) state = "down";
	} else if (prev.state === "down") {
		if (streaks.ok >= RECOVERY_SUCCESSES) state = "up";
	} else if (prev.state === "unknown") {
		state = "up";
	} else if (prev.state === "up") {
		if (streaks.slow >= SLOW_CONFIRM) state = "degraded";
	} else if (streaks.fast >= FAST_RECOVER) {
		state = "up";
	}

	const confirming = outcome.ok ? prev.state === "down" && state === "down" : state !== "down";
	return { state, streaks, changed: state !== prev.state, confirming };
}

/** Seconds until the next run: confirmations are quick, everything else follows the check's interval. */
export function nextDelaySec(intervalSec: number, confirming: boolean): number {
	return confirming ? Math.min(intervalSec, CONFIRM_DELAY_SEC) : intervalSec;
}

/** The interval with up to 10 percent of jitter either way, so checks created together do not run together. */
export function withJitter(seconds: number, random: () => number): number {
	return seconds * (0.9 + random() * 0.2);
}

export type CertLevel = "warning" | "critical" | "expired";

/** The certificate notice a check is due, or null for none. `daysLeft` is negative once expired. */
export function certLevel(
	daysLeft: number | null,
	warnDays: number,
	criticalDays: number,
): CertLevel | null {
	if (daysLeft === null) return null;
	if (daysLeft < 0) return "expired";
	if (daysLeft <= criticalDays) return "critical";
	if (daysLeft <= warnDays) return "warning";
	return null;
}

const RANK: Record<CertLevel, number> = { warning: 1, critical: 2, expired: 3 };

/** A notice is sent when the level gets worse than the last one sent; a renewed certificate (null) re-arms it. */
export function certNoticeDue(current: CertLevel | null, sent: string | null): boolean {
	if (current === null) return false;
	const before = sent === "warning" || sent === "critical" || sent === "expired" ? RANK[sent] : 0;
	return RANK[current] > before;
}
