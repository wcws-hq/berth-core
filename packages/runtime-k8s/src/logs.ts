import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { getLogger } from "@wcws/logger";
import { type LogChunk, scopeName } from "@wcws/runtime";
import type { WorkloadRef } from "@wcws/shared";
import { AsyncQueue } from "./asyncQueue";
import type { Ctx } from "./context";
import { APP_CONTAINER, workloadSelector } from "./names";
import { podName } from "./pods";

const log = getLogger("runtime-k8s");
const POD_REFRESH_MS = 2000;

type Attach = { tailLines?: number; sinceTime?: string };

/** Streams one pod's container log as complete lines. Resolves when the stream ends or is aborted. */
async function pipePod(
	ctx: Ctx,
	namespace: string,
	pod: string,
	follow: boolean,
	attach: Attach,
	prefix: string,
	queue: AsyncQueue<LogChunk>,
	signal: AbortSignal,
): Promise<"ended" | "not-started"> {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	const emit = (line: string) => queue.push({ channel: "stdout", text: `${prefix}${line}\n` });
	try {
		const body = await ctx.api.openLog(
			namespace,
			pod,
			APP_CONTAINER,
			{ follow, ...attach },
			signal,
		);
		// Not started yet (400) or gone (404): the caller retries on its next pass.
		if (!body) return "not-started";
		for await (const chunk of body) {
			pending += decoder.write(chunk);
			let nl = pending.indexOf("\n");
			while (nl >= 0) {
				emit(pending.slice(0, nl).replace(/\r$/, ""));
				pending = pending.slice(nl + 1);
				nl = pending.indexOf("\n");
			}
		}
	} catch (e) {
		// Aborting is how a consumer stops the stream; anything else is a real failure.
		if (!signal.aborted) throw e;
	}
	pending += decoder.end();
	if (pending.length > 0 && !signal.aborted) emit(pending);
	return "ended";
}

/**
 * Logs of every pod that belongs to the workload. Follow mode keeps discovering pods created by a
 * rollout and re-attaches to containers that restart, until `signal` aborts.
 */
export async function* streamLogs(
	ctx: Ctx,
	ref: WorkloadRef,
	opts: { tail: number; follow: boolean; signal: AbortSignal },
): AsyncGenerator<LogChunk> {
	const namespace = scopeName(ref);
	const queue = new AsyncQueue<LogChunk>();
	// Internal signal: also fires when the consumer stops iterating, so no stream is left attached.
	const stop = new AbortController();
	const relay = () => stop.abort();
	if (opts.signal.aborted) stop.abort();
	else opts.signal.addEventListener("abort", relay, { once: true });
	const signal = stop.signal;
	const lastSeen = new Map<string, string>();
	const running = new Map<string, Promise<void>>();

	const sinceNow = () => new Date(Date.now() - 1000).toISOString();
	// `tail: 0` means "only new lines" which the log API expresses as a start time, not a line count.
	const initial: Attach = opts.tail > 0 ? { tailLines: opts.tail } : { sinceTime: sinceNow() };

	const supervise = async () => {
		let first = true;
		try {
			for (;;) {
				if (signal.aborted) break;
				const pods = await ctx.api.list("Pod", { namespace, labelSelector: workloadSelector(ref) });
				const live = pods
					.filter((p) => !p.metadata?.deletionTimestamp)
					.sort((a, b) => podName(a).localeCompare(podName(b)));
				const prefixed = live.length > 1;
				for (const pod of live) {
					const name = podName(pod);
					if (running.has(name)) continue;
					const attach: Attach = lastSeen.has(name)
						? { sinceTime: lastSeen.get(name) }
						: first
							? initial
							: {};
					const prefix = prefixed ? `[${name}] ` : "";
					const task = pipePod(
						ctx,
						namespace,
						name,
						opts.follow,
						attach,
						prefix,
						queue,
						signal,
					).then(
						(outcome) => {
							if (outcome === "ended") lastSeen.set(name, new Date().toISOString());
							running.delete(name);
						},
						(e: unknown) => {
							running.delete(name);
							queue.fail(e instanceof Error ? e : new Error(String(e)));
							stop.abort();
						},
					);
					running.set(name, task);
					if (!opts.follow) await task;
				}
				first = false;
				if (!opts.follow) break;
				await sleep(POD_REFRESH_MS, undefined, { signal }).catch(() => undefined);
			}
			await Promise.all(running.values());
			queue.end();
		} catch (e) {
			log.error({ err: e instanceof Error ? e.message : String(e) }, "log streaming failed");
			queue.fail(e instanceof Error ? e : new Error(String(e)));
		}
	};
	const done = supervise();
	try {
		yield* queue;
	} finally {
		stop.abort();
		opts.signal.removeEventListener("abort", relay);
		await done.catch(() => undefined);
	}
}
