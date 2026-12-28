import type { ModuleLogger } from "./index";

type CrashLog = Pick<ModuleLogger, "fatal">;

export type CrashHandlerOptions = {
	log: CrashLog;
	exit(code: number): void;
	/** Write buffered log files before exiting. */
	flush(): void;
	/** Test seam; defaults to the real process. */
	process?: {
		on(event: string, listener: (error: unknown, origin: string) => void): unknown;
		off(event: string, listener: (error: unknown, origin: string) => void): unknown;
	};
};

/**
 * Policy for errors nobody handled: log them once with their origin, flush the log files and exit
 * non-zero. Carrying on after an uncaught exception or a rejected promise nobody awaited leaves the
 * process in a state no one has reasoned about, so a restart by the supervisor is the safe outcome.
 * Returns a function that removes the handlers (tests).
 */
export function installCrashHandlers(opts: CrashHandlerOptions): () => void {
	const proc = opts.process ?? process;
	let crashing = false;
	const crash = (err: unknown, origin: string) => {
		if (crashing) return;
		crashing = true;
		opts.log.fatal({ err, origin }, "unhandled error, exiting");
		opts.flush();
		opts.exit(1);
	};
	const onException = (err: unknown, origin: string) => crash(err, origin);
	const onRejection = (reason: unknown) => crash(reason, "unhandledRejection");
	proc.on("uncaughtException", onException);
	proc.on("unhandledRejection", onRejection);
	return () => {
		proc.off("uncaughtException", onException);
		proc.off("unhandledRejection", onRejection);
	};
}
