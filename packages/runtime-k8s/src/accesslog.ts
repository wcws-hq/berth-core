import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { getLogger } from "@wcws/logger";
import { AsyncQueue } from "./asyncQueue";
import type { Ctx } from "./context";
import { podName } from "./pods";

const log = getLogger("runtime-k8s");

const POD_REFRESH_MS = 5000;
/** A line longer than this is not an access log record; it is skipped without being kept in memory. */
const MAX_LINE_CHARS = 64 * 1024;

type TraefikPod = { name: string; container: string };

/** Streams one controller pod's log as complete lines. Resolves when the stream ends or is aborted. */
async function pipePod(
	ctx: Ctx,
	pod: TraefikPod,
	sinceTime: string,
	queue: AsyncQueue<string>,
	signal: AbortSignal,
): Promise<void> {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	try {
		const body = await ctx.api.openLog(
			ctx.cfg.ingressNamespace,
			pod.name,
			pod.container,
			{ follow: true, sinceTime },
			signal,
		);
		// Not started yet (400) or gone (404): the next pass retries.
		if (!body) return;
		for await (const chunk of body) {
			pending += decoder.write(chunk);
			let nl = pending.indexOf("\n");
			while (nl >= 0) {
				const line = pending.slice(0, nl).replace(/\r$/, "");
				if (line.length > 0 && line.length <= MAX_LINE_CHARS) queue.push(line);
				pending = pending.slice(nl + 1);
				nl = pending.indexOf("\n");
			}
			if (pending.length > MAX_LINE_CHARS) pending = "";
		}
	} catch (e) {
		if (!signal.aborted) throw e;
	}
}

/**
 * The ingress controller's log lines, new lines only, from every controller pod (they are discovered again every
 * few seconds, so a rollout or a restart of the controller keeps being followed) until `signal` aborts. The
 * controller writes its own log to the same stream; the caller keeps only the lines that parse as access log
 * records. Requires `accessLog.enabled` with the JSON format in the Traefik chart values
 * (`deploy/k8s/traefik-values.yaml`).
 */
export async function* streamAccessLog(
	ctx: Ctx,
	opts: { signal: AbortSignal },
): AsyncGenerator<string> {
	const queue = new AsyncQueue<string>();
	const stop = new AbortController();
	const relay = () => stop.abort();
	if (opts.signal.aborted) stop.abort();
	else opts.signal.addEventListener("abort", relay, { once: true });
	const signal = stop.signal;
	const selector = Object.entries(ctx.cfg.ingressPodLabels)
		.map(([k, v]) => `${k}=${v}`)
		.join(",");
	const running = new Map<string, Promise<void>>();
	const lastSeen = new Map<string, string>();
	const startedAt = new Date(Date.now() - 1000).toISOString();

	const supervise = async () => {
		try {
			while (!signal.aborted) {
				const pods = await ctx.api.list("Pod", {
					namespace: ctx.cfg.ingressNamespace,
					labelSelector: selector,
				});
				for (const pod of pods) {
					const name = podName(pod);
					const container = pod.spec?.containers[0]?.name;
					if (pod.metadata?.deletionTimestamp || !container || running.has(name)) continue;
					const since = lastSeen.get(name) ?? startedAt;
					const task = pipePod(ctx, { name, container }, since, queue, signal).then(
						() => {
							lastSeen.set(name, new Date().toISOString());
							running.delete(name);
						},
						(e: unknown) => {
							running.delete(name);
							log.warn(
								{ pod: name, err: e instanceof Error ? e.message : String(e) },
								"following the ingress access log failed, retrying",
							);
						},
					);
					running.set(name, task);
				}
				await sleep(POD_REFRESH_MS, undefined, { signal }).catch(() => undefined);
			}
			await Promise.all(running.values());
			queue.end();
		} catch (e) {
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
