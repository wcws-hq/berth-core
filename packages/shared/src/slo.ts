import { z } from "zod";

/**
 * Progressive delivery judged by real traffic. `strategy.slo` turns a canary into a stepped rollout that the
 * deploy engine promotes or rolls back from the error rate and latency the edge proxy measured for the canary
 * and the stable revision. Everything here is pure: the engine only feeds it numbers.
 */

export const SLO_MAX_STEPS = 8;
export const SLO_DEFAULT_STEPS: readonly number[] = [5, 25, 50];
export const SLO_MIN_OBSERVE_SEC = 30;
export const SLO_MAX_OBSERVE_SEC = 3600;
export const SLO_DEFAULT_OBSERVE_SEC = 120;
export const SLO_DEFAULT_MIN_REQUESTS = 30;
export const SLO_MAX_MIN_REQUESTS = 1_000_000;
export const SLO_DEFAULT_MAX_ERROR_RATE_PCT = 2;
export const SLO_MAX_P95_MS = 600_000;
export const SLO_MAX_P95_REGRESSION_PCT = 1000;
/** How often a step with too little traffic is extended (by another `observeSec` each time) before it is given up. */
export const SLO_MAX_EXTENSIONS = 3;
/** Requests in the first seconds after a weight change are ignored: connections and caches are still moving over. */
export const SLO_SETTLE_SEC = 10;
/** Records reach the control plane a few seconds after the proxy wrote them; the newest seconds are not judged yet. */
export const SLO_INGEST_LAG_SEC = 5;
/** Evaluation rows kept per deployment (steps times extensions, with room for the closing row). */
export const SLO_MAX_EVALUATION_ROWS = 48;

export const INSUFFICIENT_TRAFFIC_POLICIES = ["extend", "promote", "rollback"] as const;
export const InsufficientTrafficSchema = z.enum(INSUFFICIENT_TRAFFIC_POLICIES);
export type InsufficientTraffic = z.infer<typeof InsufficientTrafficSchema>;

export const SloSchema = z
	.object({
		/** Share of traffic (percent) the canary gets at each step. Strictly ascending; 100 is the promotion itself. */
		steps: z
			.array(z.number().int().min(1).max(99))
			.min(1)
			.max(SLO_MAX_STEPS)
			.default([...SLO_DEFAULT_STEPS]),
		/** Seconds each step is observed before it is judged. */
		observeSec: z
			.number()
			.int()
			.min(SLO_MIN_OBSERVE_SEC)
			.max(SLO_MAX_OBSERVE_SEC)
			.default(SLO_DEFAULT_OBSERVE_SEC),
		/** Canary requests a step needs before its numbers mean anything. */
		minRequests: z
			.number()
			.int()
			.min(1)
			.max(SLO_MAX_MIN_REQUESTS)
			.default(SLO_DEFAULT_MIN_REQUESTS),
		/** Highest share of 5xx responses of the canary, in percent. 4xx never counts. */
		maxErrorRatePct: z.number().min(0).max(100).default(SLO_DEFAULT_MAX_ERROR_RATE_PCT),
		/** Absolute ceiling for the canary's 95th percentile latency. */
		maxP95Ms: z.number().int().min(1).max(SLO_MAX_P95_MS).optional(),
		/** How much slower than the stable revision (same window) the canary's p95 may be, in percent. */
		maxP95RegressionPct: z.number().min(0).max(SLO_MAX_P95_REGRESSION_PCT).optional(),
		/** What to do when a step ends without `minRequests` canary requests. `extend` retries, then rolls back. */
		onInsufficientTraffic: InsufficientTrafficSchema.default("extend"),
		/** Also roll back when the canary's replicas stop being healthy while it is observed. */
		requireHealthy: z.boolean().default(true),
	})
	.superRefine((slo, ctx) => {
		slo.steps.forEach((step, i) => {
			const previous = slo.steps[i - 1];
			if (previous !== undefined && step <= previous) {
				ctx.addIssue({
					code: "custom",
					path: ["steps", i],
					message: `Steps must increase: ${step}% does not come after ${previous}%.`,
				});
			}
		});
	});
export type Slo = z.infer<typeof SloSchema>;

/** The thresholds with every default filled in, for forms and tests. */
export const SLO_DEFAULTS: Slo = SloSchema.parse({});

/* ------------------------------------------------------------------ measurements */

/** What was measured for one side (canary or stable) in one window. */
export type SloSample = { requests: number; errors: number; p95Ms: number | null };

export const SloSideSchema = z.object({
	requests: z.number().int().min(0),
	errors: z.number().int().min(0),
	/** 5xx per request in percent, null without requests. */
	errorRatePct: z.number().min(0).max(100).nullable(),
	p95Ms: z.number().min(0).nullable(),
});
export type SloSide = z.infer<typeof SloSideSchema>;

export function sloSide(sample: SloSample): SloSide {
	return {
		requests: sample.requests,
		errors: sample.errors,
		errorRatePct: sample.requests > 0 ? (sample.errors * 100) / sample.requests : null,
		p95Ms: sample.requests > 0 ? sample.p95Ms : null,
	};
}

export const SLO_VERDICTS = ["pass", "insufficient", "breach"] as const;
export type SloVerdict = (typeof SLO_VERDICTS)[number];

export type SloEvaluation = {
	verdict: SloVerdict;
	/** Every reason, in words with the numbers, a breach or an inconclusive window has. */
	reasons: string[];
	/** Not enough traffic to judge, but the canary's few requests already exceed the error limit. */
	failing: boolean;
	canary: SloSide;
	stable: SloSide;
};

const pct = (value: number): string => `${Number(value.toFixed(2))}%`;
const ms = (value: number): string => `${Math.round(value)} ms`;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Judges one window. Both samples come from the same window (apples to apples). `breach` needs at least
 * `minRequests` canary requests; with fewer the verdict is `insufficient`, flagged `failing` when the few
 * requests there are already exceed the error limit.
 */
export function evaluateSlo(
	slo: Slo,
	canarySample: SloSample,
	stableSample: SloSample,
): SloEvaluation {
	const canary = sloSide(canarySample);
	const stable = sloSide(stableSample);
	// Integer arithmetic where possible: `errors * 100 > max * requests` has no rounding to argue about.
	const errorsOver =
		canary.requests > 0 && canary.errors * 100 > slo.maxErrorRatePct * canary.requests;
	const errorReason = `the canary's error rate is ${pct(canary.errorRatePct ?? 0)} (${plural(canary.errors, "5xx response")} of ${plural(canary.requests, "request")}), above the limit of ${pct(slo.maxErrorRatePct)}`;

	if (canary.requests < slo.minRequests) {
		const reasons = [
			`the canary served ${plural(canary.requests, "request")}, fewer than the ${slo.minRequests} needed to judge it`,
		];
		if (errorsOver) reasons.push(errorReason);
		return { verdict: "insufficient", reasons, failing: errorsOver, canary, stable };
	}

	const reasons: string[] = [];
	if (errorsOver) reasons.push(errorReason);
	if (slo.maxP95Ms !== undefined && canary.p95Ms !== null && canary.p95Ms > slo.maxP95Ms) {
		reasons.push(
			`the canary's p95 latency is ${ms(canary.p95Ms)}, above the limit of ${ms(slo.maxP95Ms)}`,
		);
	}
	if (slo.maxP95RegressionPct !== undefined && canary.p95Ms !== null) {
		const comparable = stable.requests >= slo.minRequests && stable.p95Ms !== null;
		if (comparable && stable.p95Ms !== null) {
			const allowed = stable.p95Ms * (1 + slo.maxP95RegressionPct / 100);
			if (canary.p95Ms > allowed) {
				const regression =
					stable.p95Ms > 0 ? ((canary.p95Ms - stable.p95Ms) * 100) / stable.p95Ms : 0;
				reasons.push(
					`the canary's p95 latency is ${ms(canary.p95Ms)} against ${ms(stable.p95Ms)} for the stable revision, ${pct(regression)} slower, above the allowed ${pct(slo.maxP95RegressionPct)}`,
				);
			}
		}
	}
	return {
		verdict: reasons.length > 0 ? "breach" : "pass",
		reasons,
		failing: false,
		canary,
		stable,
	};
}

/* ------------------------------------------------------------------ decisions */

export const SLO_STEP_VERDICTS = [
	"pass",
	"breach",
	"extended",
	"insufficient_promoted",
	"insufficient_rollback",
	"unhealthy",
	"manual_promote",
	"manual_abort",
	"cancelled",
	"interrupted",
	"error",
] as const;
export const SloStepVerdictSchema = z.enum(SLO_STEP_VERDICTS);
export type SloStepVerdict = z.infer<typeof SloStepVerdictSchema>;

export type SloDecision =
	| { action: "advance"; verdict: "pass"; reason: string }
	| { action: "extend"; verdict: "extended"; reason: string }
	| { action: "promote"; verdict: "insufficient_promoted"; reason: string }
	| { action: "abort"; verdict: "breach" | "insufficient_rollback"; reason: string };

const joinReasons = (reasons: readonly string[]): string => {
	const text = reasons.join("; ");
	return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Mid-step check: a proven breach ends the step at once instead of waiting for its deadline. */
export function earlyBreach(evaluation: SloEvaluation): SloDecision | null {
	if (evaluation.verdict !== "breach") return null;
	return { action: "abort", verdict: "breach", reason: joinReasons(evaluation.reasons) };
}

/**
 * What to do when a step's observation time is up. `extensionsUsed` counts the extensions this step already got.
 * A canary that fails on the few requests it got is never promoted for lack of traffic.
 */
export function decideStep(
	slo: Slo,
	evaluation: SloEvaluation,
	extensionsUsed: number,
): SloDecision {
	if (evaluation.verdict === "breach") {
		return { action: "abort", verdict: "breach", reason: joinReasons(evaluation.reasons) };
	}
	if (evaluation.verdict === "pass") {
		return { action: "advance", verdict: "pass", reason: "Within every limit." };
	}
	const why = joinReasons(evaluation.reasons);
	if (slo.onInsufficientTraffic === "promote") {
		return evaluation.failing
			? { action: "abort", verdict: "breach", reason: why }
			: {
					action: "promote",
					verdict: "insufficient_promoted",
					reason: `${why}. The traffic policy promotes a canary that could not be judged.`,
				};
	}
	if (slo.onInsufficientTraffic === "extend" && extensionsUsed < SLO_MAX_EXTENSIONS) {
		return {
			action: "extend",
			verdict: "extended",
			reason: `${why}. Observing for another ${slo.observeSec}s (extension ${extensionsUsed + 1} of ${SLO_MAX_EXTENSIONS}).`,
		};
	}
	return {
		action: "abort",
		verdict: "insufficient_rollback",
		reason:
			slo.onInsufficientTraffic === "extend"
				? `${why}, even after ${plural(SLO_MAX_EXTENSIONS, "extension")}`
				: why,
	};
}

/** The part of a step's timeline the measurement covers: after the settle time, up to the ingest lag before now. */
export function evaluationWindow(
	stepStartedMs: number,
	nowMs: number,
): { fromMs: number; toMs: number } {
	return {
		fromMs: stepStartedMs + SLO_SETTLE_SEC * 1000,
		toMs: nowMs - SLO_INGEST_LAG_SEC * 1000,
	};
}

/** When a step is judged: its observation time, plus one more per extension. */
export function stepDeadlineMs(
	stepStartedMs: number,
	observeSec: number,
	extensions: number,
): number {
	return stepStartedMs + observeSec * 1000 * (1 + extensions);
}

/* ------------------------------------------------------------------ persisted state */

const iso = z.string().max(40);

/** One row of the evaluation table: what a step measured and how it ended. */
export const SloEvaluationRowSchema = z.object({
	/** 1-based step number; 0 for rows that are not a step (a manual action before the first weight). */
	step: z.number().int().min(0),
	weight: z.number().int().min(0).max(100),
	startedAt: iso,
	endedAt: iso,
	canary: SloSideSchema,
	stable: SloSideSchema,
	verdict: SloStepVerdictSchema,
	reason: z.string().max(1000),
});
export type SloEvaluationRow = z.infer<typeof SloEvaluationRowSchema>;

export const CANARY_PHASES = [
	"starting",
	"observing",
	"promoting",
	"aborting",
	"promoted",
	"aborted",
	/** The promotion or the rollback itself failed; the node's state needs a person. */
	"failed",
] as const;
export const CanaryPhaseSchema = z.enum(CANARY_PHASES);
export type CanaryPhase = z.infer<typeof CanaryPhaseSchema>;

export const CANARY_REQUESTS = ["promote", "abort"] as const;
export type CanaryRequest = (typeof CANARY_REQUESTS)[number];

/** What `deployment.canary` stores: the live position of a stepped rollout and its evaluation table. */
export const CanaryStateSchema = z.object({
	phase: CanaryPhaseSchema,
	slo: SloSchema,
	canaryRevisionId: z.string(),
	/** Index into `slo.steps` of the step being observed. */
	stepIndex: z.number().int().min(0),
	/** Share of traffic the canary gets right now. */
	weight: z.number().int().min(0).max(100),
	/** When the current weight was set; the observation clock starts here. Null before the first step. */
	stepStartedAt: iso.nullable(),
	extensions: z.number().int().min(0),
	/** A promote or abort a person asked for; the decision loop acts on it at its next tick. */
	request: z.enum(CANARY_REQUESTS).nullable(),
	requestedBy: z.string().nullable(),
	evaluations: z.array(SloEvaluationRowSchema).max(SLO_MAX_EVALUATION_ROWS),
	/** The reason the rollout ended, when it did. */
	outcome: z.string().max(2000).nullable(),
});
export type CanaryState = z.infer<typeof CanaryStateSchema>;

/** Phases in which the rollout is still undecided. */
export const CANARY_ACTIVE_PHASES: readonly CanaryPhase[] = [
	"starting",
	"observing",
	"promoting",
	"aborting",
];

export function isCanaryActive(state: Pick<CanaryState, "phase"> | null | undefined): boolean {
	return state != null && CANARY_ACTIVE_PHASES.includes(state.phase);
}

/** The state a rollout starts in, once the canary is healthy and receives nothing yet. */
export function initialCanaryState(slo: Slo, canaryRevisionId: string): CanaryState {
	return {
		phase: "starting",
		slo,
		canaryRevisionId,
		stepIndex: 0,
		weight: 0,
		stepStartedAt: null,
		extensions: 0,
		request: null,
		requestedBy: null,
		evaluations: [],
		outcome: null,
	};
}
