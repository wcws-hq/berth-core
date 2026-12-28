import type { ModuleLogger } from "@wcws/logger";

type Log = Pick<ModuleLogger, "info" | "warn" | "error" | "fatal">;

export type ShutdownStep = { name: string; run(): Promise<unknown> | unknown };

export type ShutdownOptions = {
	/** Run in order. A step that throws is logged and the sequence carries on with the next one. */
	steps: readonly ShutdownStep[];
	/** Everything must be done by then, or the process exits non-zero with whatever is still open. */
	timeoutMs: number;
	log: Log;
	exit(code: number): void;
};

/**
 * Run the shutdown steps under one hard deadline. A stuck step cannot keep the process alive past
 * `timeoutMs`: the deadline logs which step hung and exits with code 1, so the orchestrator sees a
 * failed stop instead of a SIGKILL after its own, longer timeout. A step that throws also makes
 * the exit code 1 once the rest has run.
 */
export async function runShutdown(opts: ShutdownOptions): Promise<void> {
	const { log } = opts;
	let current = "starting";
	const deadline = setTimeout(() => {
		log.error({ step: current, timeoutMs: opts.timeoutMs }, "shutdown timed out, exiting anyway");
		opts.exit(1);
	}, opts.timeoutMs);
	let failed = 0;
	for (const step of opts.steps) {
		current = step.name;
		try {
			await step.run();
		} catch (err) {
			failed++;
			log.error({ err, step: step.name }, "shutdown step failed");
		}
	}
	clearTimeout(deadline);
	log.info({ failedSteps: failed }, "stopped");
	opts.exit(failed > 0 ? 1 : 0);
}
