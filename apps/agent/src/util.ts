import { scrubString } from "@wcws/logger";
import { AppError } from "@wcws/shared";

export type Clock = { now(): number };
export const systemClock: Clock = { now: () => Date.now() };

/** Adding a variant to a discriminated union makes every call site that ends here a compile error. */
export function assertNever(_value: never): never {
	// The value is not echoed: ops can carry secrets.
	throw new Error("unhandled variant");
}

/** Message of any thrown value with credential-shaped substrings removed, safe for logs and replies. */
export function errorMessage(e: unknown): string {
	return scrubString(e instanceof Error ? e.message : String(e));
}

/** Resolves after `ms`, or immediately (without throwing) when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Rejects with AGENT_TIMEOUT when `promise` does not settle in time. The work itself is not cancelled. */
export function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() =>
				reject(new AppError("AGENT_TIMEOUT", `${what} timed out after ${Math.round(ms / 1000)}s`)),
			ms,
		);
		promise.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e: unknown) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

export function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
