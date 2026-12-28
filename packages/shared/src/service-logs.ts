import { z } from "zod";

/** How far back the log viewer reads; leaving it out means all time. */
export const LogRangeSchema = z.enum(["5m", "30m", "1h", "6h", "24h"]);
export type LogRange = z.infer<typeof LogRangeSchema>;

const LOG_RANGE_SECONDS: Record<LogRange, number> = {
	"5m": 5 * 60,
	"30m": 30 * 60,
	"1h": 60 * 60,
	"6h": 6 * 60 * 60,
	"24h": 24 * 60 * 60,
};

/** The engine's `since` option for a range (unix seconds), or undefined for all time. */
export function logSince(range: LogRange | undefined, nowMs: number): number | undefined {
	return range === undefined
		? undefined
		: Math.max(0, Math.floor(nowMs / 1000) - LOG_RANGE_SECONDS[range]);
}

/** The line limits the viewer offers; the API accepts up to the largest. */
export const LOG_LIMITS = [100, 200, 500, 1000, 5000] as const;

/** One container of a service, as the node reports it. */
export const WorkloadContainerSchema = z.object({
	/** Full container id; it is what addresses the container in `stream.logs`. */
	id: z.string().min(1).max(80),
	name: z.string().max(256),
	state: z.string().max(32),
	/** The engine's own words for how long it has been in that state, for example "Up 4 days". */
	status: z.string().max(256),
	createdAt: z.string().nullable(),
	replica: z.number().int().min(0).nullable(),
	/** `current` serves traffic, `canary` is a held canary, `previous` is an older revision still on the node. */
	group: z.enum(["current", "canary", "previous"]),
});
export type WorkloadContainer = z.infer<typeof WorkloadContainerSchema>;

export const WorkloadContainersResultSchema = z.object({
	containers: z.array(WorkloadContainerSchema).max(100),
});
