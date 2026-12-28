import { getLogger } from "@wcws/logger";
import {
	AppError,
	type DumpRef,
	type ImportJobResult,
	ImportJobResultSchema,
	type ImportPhase,
	type Op,
	type WorkloadRef,
} from "@wcws/shared";
import { getAgentHub } from "../gateway/hub";
import type { PhasePlan } from "./import-scripts";
import { redactValues } from "./redact";

const log = getLogger("database.import");

/** The node adds time for pulling the image to a job's own timeout; the control plane waits for that and some more. */
const NODE_SLACK_MS = 30 * 60_000;
const CANCEL_TIMEOUT_MS = 15_000;
/** Lines of output kept in memory per phase, for the failure message of a probe. */
const TAIL_LINES = 6;

export type PhaseRequest = {
	nodeId: string;
	jobId: string;
	/** The target database workload: its environment network is where the job runs. */
	ref: WorkloadRef;
	phase: ImportPhase;
	plan: PhasePlan;
	timeoutSec: number;
	/** The source host the node resolves, checks and pins. Absent for a phase that never contacts the source. */
	source?: { host: string; allowPrivate: boolean };
	/**
	 * The dump volume of an import from an upload, for a phase that reads the file. `fetch` makes the node download
	 * it first; `keep` leaves the volume for the next phase when this one succeeds.
	 */
	dump?: { volumeId: string; fetch?: DumpRef; keep: boolean };
	/** One redacted line of the job's output. */
	onLog?: (line: string) => void;
	signal?: AbortSignal;
};

export type PhaseOutcome = ImportJobResult & {
	/** The last lines of output, redacted. */
	tail: string[];
};

/**
 * Runs one phase on the target's node and waits for its result. A node that cannot be reached, refuses the op or
 * answers something unreadable is an `AppError` whose message carries no credential.
 */
export async function runPhase(req: PhaseRequest): Promise<PhaseOutcome> {
	const op: Op = {
		kind: "job.import",
		jobId: req.jobId,
		phase: req.phase,
		ref: req.ref,
		image: req.plan.image,
		command: req.plan.command,
		env: req.plan.env,
		...(req.source ? { source: req.source } : {}),
		workVolume: req.plan.workVolume,
		...(req.dump ? { dump: req.dump } : {}),
		memoryMiB: req.plan.memoryMiB,
		timeoutSec: req.timeoutSec,
	};
	const tail: string[] = [];
	let raw: unknown;
	try {
		raw = await getAgentHub().call(req.nodeId, op, {
			timeoutMs: req.timeoutSec * 1000 + NODE_SLACK_MS,
			...(req.signal ? { signal: req.signal } : {}),
			onEvent: (event) => {
				if (event.event !== "job.log" || event.jobId !== req.jobId) return;
				const line = redactValues(event.line, req.plan.secrets);
				tail.push(line);
				if (tail.length > TAIL_LINES) tail.shift();
				req.onLog?.(line);
			},
		});
	} catch (err) {
		if (err instanceof AppError) {
			throw new AppError(err.code, redactValues(err.message, req.plan.secrets), err.details);
		}
		throw err;
	}
	const parsed = ImportJobResultSchema.safeParse(raw);
	if (!parsed.success) {
		throw new AppError("RUNTIME_ERROR", "The node answered in a way Berth does not understand.");
	}
	return { ...parsed.data, tail };
}

/** Asks the node to kill the container of a job. Best effort: a node that is gone has already killed it. */
export async function cancelPhase(nodeId: string, jobId: string): Promise<void> {
	try {
		await getAgentHub().call(
			nodeId,
			{ kind: "job.cancel", jobId },
			{ timeoutMs: CANCEL_TIMEOUT_MS },
		);
	} catch (err) {
		log.warn({ err, jobId, nodeId }, "the node could not be asked to stop an import job");
	}
}
