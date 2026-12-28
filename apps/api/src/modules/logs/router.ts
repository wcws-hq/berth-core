import { type LogRecord, logModules, queryLogs, scrubString } from "@wcws/logger";
import { z } from "zod";
import { holdsOperatorPermission } from "../../operator";
import { MAX_PAGE } from "../../pagination";
import { type OrgContext, orgProcedure, router } from "../../trpc";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

const QueryInput = z.object({
	level: z.enum(LEVELS).optional(),
	module: z.string().max(64).optional(),
	requestId: z.string().max(64).optional(),
	search: z.string().max(200).optional(),
	sinceTs: z.number().int().min(0).optional(),
	limit: z.number().int().min(1).max(MAX_PAGE).default(100),
});

const TAIL_POLL_MS = 500;

/** Scrub credential-shaped text inside an arbitrary value (raw error objects carry free-form fields). */
function scrubValue(value: unknown): unknown {
	if (typeof value === "string") return scrubString(value);
	try {
		return JSON.parse(scrubString(JSON.stringify(value) ?? "null"));
	} catch {
		return "[unreadable]";
	}
}

/**
 * Platform logs are instance-wide. A record is returned when it carries the caller's `orgId`. Records without
 * any organization (gateway, startup, request lines, other tenants' activity) describe the whole instance, so only
 * an owner or admin (`settings:update`) of the instance operator organization gets them; on a single-organization
 * instance that is everyone who could see them before. Members get a fixed set of fields: raw error objects and
 * request details stay out. Free text is scrubbed on the way out.
 */
function viewFor(ctx: Pick<OrgContext, "org" | "perms">) {
	const orgId = ctx.org.orgId;
	const instanceAdmin = ctx.perms.has("settings:update");
	const operator = holdsOperatorPermission(ctx, "settings:update");
	const project = (r: LogRecord): LogRecord => {
		const msg = scrubString(r.msg);
		if (!instanceAdmin) {
			// Everything else on a record (request details, raw errors) is instance-level detail.
			const out: LogRecord = { time: r.time, level: r.level, module: r.module, msg };
			if (r.requestId !== undefined) out.requestId = r.requestId;
			if (r.orgId !== undefined) out.orgId = r.orgId;
			return out;
		}
		const out: LogRecord = { ...r, msg };
		if (r.err !== undefined) out.err = scrubValue(r.err);
		return out;
	};
	const visible = (r: LogRecord): boolean =>
		r.orgId === orgId || (r.orgId === undefined && operator);
	return {
		project,
		/** Visibility plus free-text search, both decided on what the caller is allowed to see. */
		accept: (search: string | undefined) => {
			const needle = search?.toLowerCase();
			return (r: LogRecord): boolean =>
				visible(r) &&
				(needle === undefined || JSON.stringify(project(r)).toLowerCase().includes(needle));
		},
	};
}

function query(ctx: Pick<OrgContext, "org" | "perms">, q: z.infer<typeof QueryInput>): LogRecord[] {
	const view = viewFor(ctx);
	const { search, ...rest } = q;
	return queryLogs({ ...rest, accept: view.accept(search) }).map(view.project);
}

const sleep = (ms: number, signal: AbortSignal | undefined) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});

const platform = router({
	query: orgProcedure("logs", "read")
		.input(QueryInput)
		.query(({ ctx, input }) => ({ records: query(ctx, input) })),

	modules: orgProcedure("logs", "read").query(() => ({ modules: logModules() })),

	/** SSE tail: batches of records newer than the connection time, polled from the ring buffer. */
	tail: orgProcedure("logs", "read")
		.input(QueryInput.omit({ sinceTs: true, limit: true }))
		.subscription(async function* ({ ctx, input, signal }) {
			let cursorTs = Date.now();
			let seenAtCursor = new Set<string>();
			const keyOf = (r: LogRecord) => `${r.time}|${r.module}|${r.msg}|${r.requestId ?? ""}`;
			while (!signal?.aborted) {
				const fresh = query(ctx, { ...input, sinceTs: cursorTs, limit: MAX_PAGE }).filter(
					(r) => !(r.time === cursorTs && seenAtCursor.has(keyOf(r))),
				);
				if (fresh.length > 0) {
					const lastTime = Math.max(...fresh.map((r) => r.time));
					seenAtCursor = new Set([
						...(lastTime === cursorTs ? seenAtCursor : []),
						...fresh.filter((r) => r.time === lastTime).map(keyOf),
					]);
					cursorTs = lastTime;
					yield { records: fresh };
				}
				await sleep(TAIL_POLL_MS, signal);
			}
		}),
});

export const logsRouter = router({ platform });
