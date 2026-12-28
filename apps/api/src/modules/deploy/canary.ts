import { appendAudit, type Database, deployment } from "@wcws/db";
import { getLogger, scrubString } from "@wcws/logger";
import {
	type AgentHub,
	AppError,
	type CanaryState,
	decideStep,
	earlyBreach,
	evaluateSlo,
	evaluationWindow,
	type Op,
	SLO_MAX_EVALUATION_ROWS,
	type SloEvaluation,
	type SloEvaluationRow,
	type SloSample,
	type SloStepVerdict,
	stepDeadlineMs,
	type WorkloadRef,
	WorkloadStatusSchema,
} from "@wcws/shared";
import { and, eq, sql } from "drizzle-orm";
import { publishPlatformEvent } from "../../events";
import { type CanaryStatsSource, queryCanaryWindow } from "../requests/canary-stats";
import { ShutdownError } from "./abort";
import type { DeploymentLog } from "./log";
import type { DeploymentRow } from "./queue";

const log = getLogger("deploy.canary");

/** Time as the decision loop sees it. The real one is the wall clock; tests drive a fake. */
export type CanaryClock = {
	now(): number;
	/** Resolves after `ms` or as soon as `signal` aborts. */
	sleep(ms: number, signal: AbortSignal): Promise<void>;
};

const systemClock: CanaryClock = {
	now: () => Date.now(),
	sleep: (ms, signal) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		if (signal.aborted) return Promise.resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
		return promise;
	},
};

export type CanaryOptions = {
	clock: CanaryClock;
	stats: CanaryStatsSource;
	/** How often the loop looks at the numbers, at manual requests and at the canary's health. */
	tickMs: number;
	/** How long a restarted control plane waits for the node of a rollout it resumes to reconnect. */
	resumeNodeWaitMs: number;
};

export function defaultCanaryOptions(db: Database): CanaryOptions {
	return {
		clock: systemClock,
		stats: queryCanaryWindow(db),
		tickMs: 3_000,
		resumeNodeWaitMs: 5 * 60_000,
	};
}

const SET_WEIGHT_TIMEOUT_MS = 60_000;
const PROMOTE_TIMEOUT_MS = 20 * 60_000;
const ABORT_TIMEOUT_MS = 6 * 60_000;
const ABORT_ATTEMPTS = 3;
const ABORT_RETRY_MS = 2_000;
const STATUS_TIMEOUT_MS = 10_000;
/** A canary whose replicas are not all ready for this many looks in a row counts as unhealthy. */
const UNHEALTHY_LOOKS = 3;

export type CanaryResult =
	| { outcome: "promoted" }
	| { outcome: "rolled_back"; reason: string }
	| { outcome: "cancelled" }
	/** The control plane is stopping. The state stays in the database for the next start to resume. */
	| { outcome: "interrupted" }
	| { outcome: "failed"; reason: string };

export type CanaryRun = {
	db: Database;
	hub: AgentHub;
	options: CanaryOptions;
	row: Pick<DeploymentRow, "id" | "organizationId" | "serviceId">;
	serviceName: string;
	nodeId: string;
	ref: WorkloadRef;
	/** Where the rollout stands: freshly started, or read back after a restart. */
	state: CanaryState;
	signal: AbortSignal;
	dlog: DeploymentLog;
};

/** What a step decides: go on, promote now, or roll back. The verdict is what the evaluation table records. */
type Ending = {
	action: "advance" | "promote" | "abort";
	verdict: SloStepVerdict;
	reason: string;
};

const EMPTY_SAMPLE: SloSample = { requests: 0, errors: 0, p95Ms: null };

const pctText = (value: number | null): string =>
	value === null ? "no data" : `${Number(value.toFixed(2))}%`;
const msText = (value: number | null): string =>
	value === null ? "no data" : `${Math.round(value)} ms`;

function describeSide(name: string, side: SloEvaluation["canary"]): string {
	return `${name} ${side.requests} request${side.requests === 1 ? "" : "s"}, ${pctText(side.errorRatePct)} errors, p95 ${msText(side.p95Ms)}`;
}

/** Reads the manual request of a deployment, if a person asked for a promote or abort. */
async function readRequest(
	db: Database,
	row: Pick<DeploymentRow, "id" | "organizationId">,
): Promise<{ request: "promote" | "abort"; requestedBy: string | null } | null> {
	const [found] = await db
		.select({ canary: deployment.canary })
		.from(deployment)
		.where(and(eq(deployment.id, row.id), eq(deployment.organizationId, row.organizationId)))
		.limit(1);
	const request = found?.canary?.request ?? null;
	return request === null ? null : { request, requestedBy: found?.canary?.requestedBy ?? null };
}

/**
 * Writes the rollout state. A manual request that arrived since the loop last looked is kept (the loop clears it
 * only when it acts on it), so a click is never lost to a concurrent write.
 */
export async function persistCanaryState(
	db: Database,
	row: Pick<DeploymentRow, "id" | "organizationId">,
	state: CanaryState,
	opts: { clearRequest?: boolean } = {},
): Promise<void> {
	const keep = opts.clearRequest
		? sql`jsonb_build_object('request', null, 'requestedBy', null)`
		: sql`jsonb_build_object('request', canary->'request', 'requestedBy', canary->'requestedBy')`;
	await db.execute(
		sql`update deployment set canary = ${JSON.stringify(state)}::jsonb || ${keep} where id = ${row.id} and organization_id = ${row.organizationId}`,
	);
}

export type StepMeasurement = {
	evaluation: SloEvaluation;
	/** The part of the step the numbers cover; null while the settle time has not passed. */
	window: { fromMs: number; toMs: number } | null;
};

/**
 * The numbers of the step in progress: canary and stable over the same window, which starts after the settle time
 * following the weight change and ends at the ingest lag before `nowMs`.
 */
export async function measureStep(
	options: CanaryOptions,
	row: Pick<DeploymentRow, "organizationId" | "serviceId">,
	state: CanaryState,
	nowMs: number,
): Promise<StepMeasurement> {
	if (state.stepStartedAt === null) {
		return { evaluation: evaluateSlo(state.slo, EMPTY_SAMPLE, EMPTY_SAMPLE), window: null };
	}
	const window = evaluationWindow(Date.parse(state.stepStartedAt), nowMs);
	if (window.toMs <= window.fromMs) {
		return { evaluation: evaluateSlo(state.slo, EMPTY_SAMPLE, EMPTY_SAMPLE), window: null };
	}
	const sample = await options.stats({
		organizationId: row.organizationId,
		serviceId: row.serviceId,
		canaryRevisionId: state.canaryRevisionId,
		...window,
	});
	return { evaluation: evaluateSlo(state.slo, sample.canary, sample.stable), window };
}

/**
 * The decision loop of a stepped canary. After the node holds a healthy canary that receives nothing, each step
 * sets its weight, observes for `observeSec`, evaluates the canary against the stable revision from the proxy's
 * request records, and then advances, extends, promotes or rolls back. It is the only place that decides; the
 * node only carries out `setWeight`, `promote` and `abort`.
 */
class CanaryLoop {
	private state: CanaryState;
	private unhealthyLooks = 0;

	constructor(private readonly run: CanaryRun) {
		this.state = run.state;
	}

	private get clock(): CanaryClock {
		return this.run.options.clock;
	}

	async execute(): Promise<CanaryResult> {
		try {
			return await this.drive();
		} catch (err) {
			const { signal } = this.run;
			if (signal.aborted) {
				if (signal.reason instanceof ShutdownError) return { outcome: "interrupted" };
				const reason = "The deployment was cancelled.";
				await this.closeStep("cancelled", reason);
				const rolled = await this.rollBack(reason);
				return rolled.outcome === "rolled_back" ? { outcome: "cancelled" } : rolled;
			}
			log.error({ err, deploymentId: this.run.row.id }, "canary decision loop failed");
			const reason = `The rollout could not continue: ${err instanceof Error ? scrubString(err.message) : "unexpected error"}`;
			await this.closeStep("error", reason);
			return this.rollBack(reason);
		}
	}

	private async drive(): Promise<CanaryResult> {
		if (this.state.phase === "promoting") return this.promote("Resumed after a restart.");
		if (this.state.phase === "aborting") {
			return this.rollBack(this.state.outcome ?? "Resumed after a restart.");
		}
		const { steps } = this.state.slo;
		while (this.state.stepIndex < steps.length) {
			await this.enterStep();
			const ending = await this.observe();
			if (ending.action === "abort") {
				await this.closeStep(ending.verdict, ending.reason);
				return this.rollBack(ending.reason);
			}
			await this.closeStep(ending.verdict, ending.reason);
			if (ending.action === "promote") return this.promote(ending.reason);
			this.state = { ...this.state, stepIndex: this.state.stepIndex + 1 };
			await persistCanaryState(this.run.db, this.run.row, this.state);
		}
		return this.promote("Every step passed.");
	}

	/** Sets the weight of the current step. A step that was already running (a resume) keeps its clock. */
	private async enterStep(): Promise<void> {
		const { steps } = this.state.slo;
		const index = this.state.stepIndex;
		const weight = steps[index] ?? 0;
		const resuming = this.state.stepStartedAt !== null && this.state.weight === weight;
		await this.call(
			{ kind: "workload.canary.setWeight", ref: this.run.ref, percent: weight },
			SET_WEIGHT_TIMEOUT_MS,
		);
		if (resuming) {
			this.run.dlog.system(
				`Resumed step ${index + 1} of ${steps.length}: the canary has ${weight}% of the traffic.`,
			);
			return;
		}
		this.unhealthyLooks = 0;
		this.state = {
			...this.state,
			phase: "observing",
			weight,
			stepStartedAt: new Date(this.clock.now()).toISOString(),
			extensions: 0,
		};
		await persistCanaryState(this.run.db, this.run.row, this.state);
		this.run.dlog.system(
			`Step ${index + 1} of ${steps.length}: the canary now receives ${weight}% of the traffic. Observing for ${this.state.slo.observeSec}s.`,
		);
		this.publish(
			"canary.step",
			weight,
			`Step ${index + 1} of ${steps.length}: ${weight}% of the traffic goes to the canary.`,
		);
	}

	/** Watches the current step until it ends with a decision. An extension keeps watching. */
	private async observe(): Promise<Ending> {
		const { slo } = this.state;
		for (;;) {
			const { signal } = this.run;
			if (signal.aborted) throw signal.reason;
			const manual = await readRequest(this.run.db, this.run.row);
			if (manual) return this.manualEnding(manual.request);

			const now = this.clock.now();
			const problem = slo.requireHealthy ? await this.healthProblem() : null;
			const measured = await measureStep(this.run.options, this.run.row, this.state, now);
			this.lastMeasured = measured;
			if (problem) return this.unhealthyEnding(problem);

			const early = earlyBreach(measured.evaluation);
			if (early) return { action: "abort", verdict: "breach", reason: early.reason };

			const started = Date.parse(this.state.stepStartedAt ?? new Date(now).toISOString());
			if (now >= stepDeadlineMs(started, slo.observeSec, this.state.extensions)) {
				const decision = decideStep(slo, measured.evaluation, this.state.extensions);
				if (decision.action !== "extend") return decision;
				await this.closeStep(decision.verdict, decision.reason);
				this.state = { ...this.state, extensions: this.state.extensions + 1 };
				await persistCanaryState(this.run.db, this.run.row, this.state);
				this.run.dlog.system(decision.reason);
			}
			await this.clock.sleep(this.run.options.tickMs, signal);
		}
	}

	private lastMeasured: StepMeasurement | null = null;

	/** A person's request ends the step at once. The request is consumed so a restart does not act on it twice. */
	private async manualEnding(request: "promote" | "abort"): Promise<Ending> {
		await persistCanaryState(this.run.db, this.run.row, this.state, { clearRequest: true });
		return request === "promote"
			? {
					action: "promote",
					verdict: "manual_promote",
					reason: "A person promoted the canary before the steps finished.",
				}
			: { action: "abort", verdict: "manual_abort", reason: "A person rolled the canary back." };
	}

	private unhealthyEnding(problem: string): Ending {
		return { action: "abort", verdict: "unhealthy", reason: problem };
	}

	/** A sentence when the canary's replicas are not healthy (for long enough), otherwise null. */
	private async healthProblem(): Promise<string | null> {
		let phase: string | undefined;
		let detail = "";
		try {
			const data = await this.run.hub.call(
				this.run.nodeId,
				{ kind: "workload.status", refs: [this.run.ref] },
				{ timeoutMs: STATUS_TIMEOUT_MS, signal: this.run.signal },
			);
			const parsed = WorkloadStatusSchema.array().safeParse(data);
			const mine = parsed.success
				? parsed.data.find((s) => s.workloadId === this.run.ref.workloadId)
				: undefined;
			if (!mine?.canary) return null;
			phase = mine.canary.phase;
			detail = `${mine.canary.readyReplicas} of ${mine.canary.desiredReplicas} canary replicas ready${mine.canary.message ? ` (${mine.canary.message})` : ""}`;
		} catch (err) {
			if (this.run.signal.aborted) throw err;
			// The node is unreachable: the request log goes quiet too, and a step without traffic ends by policy.
			return null;
		}
		if (phase === "running") {
			this.unhealthyLooks = 0;
			return null;
		}
		this.unhealthyLooks++;
		const hard = phase === "failed" || phase === "stopped";
		return hard || this.unhealthyLooks >= UNHEALTHY_LOOKS
			? `The canary is not healthy: ${detail}.`
			: null;
	}

	/** Records the end of the step in progress in the evaluation table and the deployment log. */
	private async closeStep(verdict: SloStepVerdict, reason: string): Promise<void> {
		const now = this.clock.now();
		const measured =
			this.lastMeasured ??
			(await measureStep(this.run.options, this.run.row, this.state, now).catch(() => null));
		const evaluation =
			measured?.evaluation ?? evaluateSlo(this.state.slo, EMPTY_SAMPLE, EMPTY_SAMPLE);
		this.lastMeasured = null;
		const row: SloEvaluationRow = {
			step: this.state.stepStartedAt === null ? 0 : this.state.stepIndex + 1,
			weight: this.state.weight,
			startedAt: this.state.stepStartedAt ?? new Date(now).toISOString(),
			endedAt: new Date(now).toISOString(),
			canary: evaluation.canary,
			stable: evaluation.stable,
			verdict,
			reason: reason.slice(0, 1000),
		};
		this.state = {
			...this.state,
			evaluations: [...this.state.evaluations, row].slice(-SLO_MAX_EVALUATION_ROWS),
		};
		await persistCanaryState(this.run.db, this.run.row, this.state);
		const where =
			row.step === 0
				? "Before the first step"
				: `Step ${row.step} of ${this.state.slo.steps.length}`;
		this.run.dlog.system(
			`${where} at ${row.weight}%: ${describeSide("canary", row.canary)}; ${describeSide("stable", row.stable)}. Verdict: ${verdict}. ${reason}`,
		);
	}

	private async promote(reason: string): Promise<CanaryResult> {
		this.state = { ...this.state, phase: "promoting" };
		await persistCanaryState(this.run.db, this.run.row, this.state);
		this.run.dlog.system(`Promoting the canary: ${reason}`);
		try {
			await this.call({ kind: "workload.canary.promote", ref: this.run.ref }, PROMOTE_TIMEOUT_MS);
		} catch (err) {
			if (!(await this.alreadyPromoted(err))) {
				const message = `The canary could not be promoted: ${err instanceof Error ? scrubString(err.message) : "unexpected error"}`;
				await this.finishState("failed", message);
				return {
					outcome: "failed",
					reason: `${message} Check the service on its node; redeploy to replace what runs there.`,
				};
			}
		}
		const detail = `The canary was promoted to 100% of the traffic. ${reason}`;
		await this.finishState("promoted", detail);
		this.run.dlog.system("The canary is now the only revision.");
		this.publish("canary.promoted", 100, reason);
		await this.audit("deployment.canary_promote", detail);
		return { outcome: "promoted" };
	}

	/** A promotion that finished on the node but whose answer never arrived (restart): the node reports the canary's revision as the stable one. */
	private async alreadyPromoted(err: unknown): Promise<boolean> {
		if (!(err instanceof AppError) || err.code !== "CONFLICT") return false;
		try {
			const data = await this.run.hub.call(
				this.run.nodeId,
				{ kind: "workload.status", refs: [this.run.ref] },
				{ timeoutMs: STATUS_TIMEOUT_MS },
			);
			const parsed = WorkloadStatusSchema.array().safeParse(data);
			const mine = parsed.success
				? parsed.data.find((s) => s.workloadId === this.run.ref.workloadId)
				: undefined;
			return mine?.canary === undefined && mine?.revisionId === this.state.canaryRevisionId;
		} catch {
			return false;
		}
	}

	/** Back to the stable revision. Retried, and never cancelled by the deployment's own signal. */
	private async rollBack(reason: string): Promise<CanaryResult> {
		this.state = { ...this.state, phase: "aborting", outcome: reason.slice(0, 2000) };
		await persistCanaryState(this.run.db, this.run.row, this.state);
		this.run.dlog.system(`Rolling the canary back: ${reason}`);
		let failure = "";
		for (let attempt = 1; attempt <= ABORT_ATTEMPTS; attempt++) {
			try {
				await this.run.hub.call(
					this.run.nodeId,
					{ kind: "workload.canary.abort", ref: this.run.ref },
					{ timeoutMs: ABORT_TIMEOUT_MS },
				);
				failure = "";
				break;
			} catch (err) {
				failure = err instanceof Error ? scrubString(err.message) : "unexpected error";
				if (attempt < ABORT_ATTEMPTS)
					await this.clock.sleep(ABORT_RETRY_MS, new AbortController().signal);
			}
		}
		if (failure !== "") {
			const message = `${reason} The rollback itself failed: ${failure}. The canary may still receive ${this.state.weight}% of the traffic: roll it back from the node or deploy again.`;
			await this.finishState("failed", message);
			return { outcome: "failed", reason: message };
		}
		await this.finishState("aborted", reason);
		this.run.dlog.system("All traffic is back on the stable revision and the canary was removed.");
		this.publish("canary.aborted", 0, reason);
		await this.audit("deployment.canary_abort", reason);
		return { outcome: "rolled_back", reason };
	}

	private async finishState(
		phase: "promoted" | "aborted" | "failed",
		outcome: string,
	): Promise<void> {
		this.state = {
			...this.state,
			phase,
			weight: phase === "promoted" ? 100 : phase === "aborted" ? 0 : this.state.weight,
			outcome: outcome.slice(0, 2000),
		};
		await persistCanaryState(this.run.db, this.run.row, this.state, { clearRequest: true });
	}

	private async call(op: Op, timeoutMs: number): Promise<unknown> {
		this.run.signal.throwIfAborted();
		return this.run.hub.call(this.run.nodeId, op, { timeoutMs, signal: this.run.signal });
	}

	private publish(
		kind: "canary.step" | "canary.promoted" | "canary.aborted",
		weight: number,
		detail: string,
	): void {
		publishPlatformEvent({
			kind,
			organizationId: this.run.row.organizationId,
			serviceId: this.run.row.serviceId,
			deploymentId: this.run.row.id,
			weight,
			detail,
			at: new Date(this.clock.now()).toISOString(),
		});
	}

	private async audit(
		action: "deployment.canary_promote" | "deployment.canary_abort",
		detail: string,
	): Promise<void> {
		try {
			await appendAudit(this.run.db, {
				organizationId: this.run.row.organizationId,
				actorType: "system",
				action,
				resourceType: "deployment",
				resourceId: this.run.row.id,
				resourceName: this.run.serviceName,
				metadata: {
					serviceId: this.run.row.serviceId,
					decidedBy: "traffic policy",
					canaryRevisionId: this.state.canaryRevisionId,
					detail: detail.slice(0, 500),
				},
			});
		} catch (err) {
			log.error({ err }, "could not audit the canary outcome");
		}
	}
}

/** Runs the decision loop to its end. Never throws: every outcome is a `CanaryResult`. */
export function runCanaryLoop(run: CanaryRun): Promise<CanaryResult> {
	return new CanaryLoop(run).execute();
}
