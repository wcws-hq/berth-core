import type { SloStepVerdict } from "@wcws/shared";

/** A bar against a threshold: how full it is (0 to 1 of the scale) and where the limit sits. */
export type ThresholdBar = { fill: number; limit: number | null; over: boolean };

/**
 * One bar of the live panel. The scale is the larger of the value and 1.5 times the limit, so the limit is always
 * visible and a value over it is visibly past the mark. No value gives an empty bar.
 */
export function thresholdBar(value: number | null, limit: number | null | undefined): ThresholdBar {
	const lim = limit ?? null;
	if (value === null)
		return { fill: 0, limit: lim === null ? null : lim / (lim * 1.5), over: false };
	const scale = Math.max(value, lim === null ? 0 : lim * 1.5, Number.EPSILON);
	return {
		fill: Math.min(1, value / scale),
		limit: lim === null ? null : lim / scale,
		over: lim !== null && value > lim,
	};
}

const VERDICT_LABELS: Record<SloStepVerdict, string> = {
	pass: "Passed",
	breach: "Limit broken",
	extended: "Observed longer",
	insufficient_promoted: "Promoted without enough traffic",
	insufficient_rollback: "Rolled back: too little traffic",
	unhealthy: "Canary unhealthy",
	manual_promote: "Promoted by a person",
	manual_abort: "Rolled back by a person",
	cancelled: "Cancelled",
	interrupted: "Interrupted",
	error: "Failed",
};

export const verdictLabel = (verdict: SloStepVerdict): string => VERDICT_LABELS[verdict];

export type VerdictTone = "good" | "warn" | "bad";

export function verdictTone(verdict: SloStepVerdict): VerdictTone {
	switch (verdict) {
		case "pass":
		case "manual_promote":
			return "good";
		case "extended":
		case "insufficient_promoted":
		case "interrupted":
			return "warn";
		default:
			return "bad";
	}
}

/** `1m 20s`, `45s`, `0s`; negative values count as zero. */
export function countdownText(seconds: number | null): string {
	if (seconds === null) return "";
	const s = Math.max(0, Math.floor(seconds));
	return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

export const rateText = (pct: number | null): string =>
	pct === null ? "no data" : `${Number(pct.toFixed(2))}%`;

export const latencyText = (ms: number | null): string =>
	ms === null ? "no data" : `${Math.round(ms)} ms`;
