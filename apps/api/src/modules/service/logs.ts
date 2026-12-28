import { service, serviceLogClear, user } from "@wcws/db";
import {
	AppError,
	isAppError,
	LogRangeSchema,
	newId,
	WorkloadContainersResultSchema,
} from "@wcws/shared";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { loadServiceContext, workloadRef } from "../deploy/context";
import { getAgentHub } from "../gateway/hub";
import { appliedClear, logsSince } from "./log-clear";

type LogEntry = { channel: "stdout" | "stderr"; data: string; seq: number };

/** Chunks waiting for the SSE consumer; beyond this a slow reader is cut off instead of buffered forever. */
const MAX_QUEUED_CHUNKS = 5000;

const CONTAINERS_TIMEOUT_MS = 15_000;

/**
 * Live container logs of a service, streamed from its node through the hub. The stream is closed on the
 * node as soon as the subscription ends (client gone, abort, or the node dropping the stream).
 */
export const serviceLogsRouter = router({
	logs: orgProcedure("logs", "read")
		.input(
			z.object({
				id: z.string().min(1).max(64),
				tail: z.number().int().min(0).max(5000).default(200),
				follow: z.boolean().default(true),
				/** One container of the service (full id from `service.containers`); left out, all replicas merged. */
				containerId: z.string().min(1).max(80).optional(),
				/** How far back to read; left out, all time. */
				range: LogRangeSchema.optional(),
				/** Also read the lines that a clear hid. For this read only; nothing is stored. */
				includeCleared: z.boolean().optional(),
			}),
		)
		.subscription(async function* ({ ctx, input, signal }) {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			if (!svc.nodeId) throw new AppError("CONFLICT", "This service is not placed on a node.");
			const hub = getAgentHub();
			const ref = workloadRef(await loadServiceContext(ctx.deps.db, svc.id));
			const markers = input.includeCleared
				? []
				: await ctx.repo.select(serviceLogClear, eq(serviceLogClear.serviceId, svc.id));
			const since = logsSince(input.range, appliedClear(markers, input.containerId), Date.now());

			const queue: LogEntry[] = [];
			let ended: string | null = null;
			let overflow = false;
			let wake: (() => void) | null = null;
			let seq = 0;
			const poke = () => wake?.();
			const handle = await hub.openStream(
				svc.nodeId,
				{
					kind: "stream.logs",
					streamId: newId("str"),
					ref,
					tail: input.tail,
					follow: input.follow,
					// Older agents drop what they do not know and answer as before, without engine timestamps.
					timestamps: true,
					...(input.containerId !== undefined ? { containerId: input.containerId } : {}),
					...(since !== undefined ? { since } : {}),
				},
				{
					onData: (channel, data) => {
						if (queue.length >= MAX_QUEUED_CHUNKS) {
							overflow = true;
						} else {
							queue.push({ channel, data, seq: seq++ });
						}
						poke();
					},
					onEnd: (reason) => {
						ended = reason;
						poke();
					},
				},
			);
			const onAbort = poke;
			signal?.addEventListener("abort", onAbort, { once: true });
			try {
				for (;;) {
					const next = queue.shift();
					if (next) {
						yield next;
						continue;
					}
					if (overflow) throw new AppError("RATE_LIMITED", "The log stream fell too far behind.");
					if (ended !== null || signal?.aborted) return;
					const { promise, resolve } = Promise.withResolvers<void>();
					wake = resolve;
					await promise;
					wake = null;
				}
			} finally {
				signal?.removeEventListener("abort", onAbort);
				handle.close();
			}
		}),

	/**
	 * The containers of the service on its node, for the viewer's picker. `supported` is false when the node's agent
	 * is too old to list them (or answered something unreadable): the viewer then offers only "all containers".
	 */
	containers: orgProcedure("logs", "read")
		.input(z.object({ id: z.string().min(1).max(64) }))
		.query(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			if (!svc.nodeId) return { containers: [], supported: true };
			const ref = workloadRef(await loadServiceContext(ctx.deps.db, svc.id));
			let data: unknown;
			try {
				data = await getAgentHub().call(
					svc.nodeId,
					{ kind: "workload.containers", ref },
					{ timeoutMs: CONTAINERS_TIMEOUT_MS },
				);
			} catch (err) {
				if (isAppError(err) && err.code === "AGENT_OFFLINE")
					return { containers: [], supported: true };
				if (isAppError(err)) return { containers: [], supported: false };
				throw err;
			}
			const parsed = WorkloadContainersResultSchema.safeParse(data);
			return parsed.success
				? { containers: parsed.data.containers, supported: true }
				: { containers: [], supported: false };
		}),

	/**
	 * Hides the older lines of a service (or of one container) from every viewer. Docker's log file cannot be erased
	 * from here, so this stores the time: `service.logs` then asks the engine only for lines newer than it. Clearing
	 * again moves the time forward.
	 */
	clearLogs: orgProcedure("service", "update")
		.meta({ rateLimit: { name: "service.logs_clear", max: 20, windowSec: 60 } })
		.input(
			z.object({
				id: z.string().min(1).max(64),
				containerId: z.string().min(1).max(80).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (!ctx.perms.has("logs:read")) {
				throw new AppError("FORBIDDEN", "You do not have permission to do this");
			}
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			return ctx.withTx(async (tx) => {
				const rows = await tx.execute<{ cleared_at: Date }>(sql`
					insert into service_log_clear (id, organization_id, service_id, container_id, cleared_at, cleared_by)
					values (${newId("slc")}, ${ctx.org.orgId}, ${svc.id}, ${input.containerId ?? null}, now(), ${ctx.user.id})
					on conflict (organization_id, service_id, (coalesce(container_id, '')))
					do update set cleared_at = now(), cleared_by = excluded.cleared_by
					returning cleared_at
				`);
				const clearedAt = rows[0]?.cleared_at;
				if (!clearedAt) throw new AppError("INTERNAL", "The clear was not recorded.");
				await audit.record(
					ctx,
					{
						action: "service.logs_clear",
						resourceType: "service",
						resourceId: svc.id,
						resourceName: svc.name,
						metadata: { containerId: input.containerId ?? null },
					},
					tx,
				);
				return { clearedAt: iso(new Date(clearedAt)) };
			});
		}),

	/** When the service, and each container on its own, was last cleared, and by whom. */
	logsClearState: orgProcedure("logs", "read")
		.input(z.object({ id: z.string().min(1).max(64) }))
		.query(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			const rows = await ctx.deps.db
				.select({
					containerId: serviceLogClear.containerId,
					clearedAt: serviceLogClear.clearedAt,
					clearedBy: user.name,
				})
				.from(serviceLogClear)
				.leftJoin(user, eq(user.id, serviceLogClear.clearedBy))
				.where(ctx.repo.where(serviceLogClear, eq(serviceLogClear.serviceId, svc.id)));
			const view = (r: (typeof rows)[number]) => ({
				clearedAt: iso(r.clearedAt),
				clearedBy: r.clearedBy,
			});
			return {
				service: rows.filter((r) => r.containerId === null).map(view)[0] ?? null,
				containers: rows
					.filter((r) => r.containerId !== null)
					.map((r) => ({ containerId: r.containerId as string, ...view(r) })),
			};
		}),
});
