import type { Ctx } from "./context";

const MAX_BYTES = 256 * 1024;
const READ_TIMEOUT_MS = 10_000;

/**
 * One-shot, size-capped read of a container's log. Used to put the last lines of a crashing
 * container into rollout failure messages. Returns "" when no log is available.
 */
export async function readLogText(
	ctx: Ctx,
	namespace: string,
	pod: string,
	container: string,
	opts: { tailLines: number; previous?: boolean },
): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	try {
		const body = await ctx.api.openLog(
			namespace,
			pod,
			container,
			{ follow: false, tailLines: opts.tailLines, previous: opts.previous },
			AbortSignal.timeout(READ_TIMEOUT_MS),
		);
		if (!body) return "";
		for await (const chunk of body) {
			chunks.push(Buffer.from(chunk));
			size += chunk.length;
			if (size >= MAX_BYTES) break;
		}
	} catch {
		// Best effort: a failed read just means the message has no log excerpt.
	}
	return Buffer.concat(chunks).toString("utf8");
}
