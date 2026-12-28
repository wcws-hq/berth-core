import { node, service } from "@wcws/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { queryAllNodesSeries, queryCapacity, queryContainers, queryThresholds } from "./monitoring";
import { buildOverview, querySeries, resolveRange } from "./service";

const Range = z.object({
	from: z.iso.datetime({ offset: true }).optional(),
	to: z.iso.datetime({ offset: true }).optional(),
	stepSec: z.number().int().min(5).max(86_400).optional(),
});
const Id = z.string().min(1).max(64);

export const metricsRouter = router({
	node: router({
		/** One node, or every node of the organization combined when `nodeId` is left out. */
		series: orgProcedure("node", "read")
			.input(Range.extend({ nodeId: Id.optional() }))
			.query(async ({ ctx, input }) => {
				if (input.nodeId === undefined) {
					return queryAllNodesSeries(ctx.deps.db, ctx.repo, resolveRange(input));
				}
				found(await ctx.repo.selectOne(node, eq(node.id, input.nodeId)), "Node");
				return querySeries(ctx.deps.db, ctx.repo, { nodeId: input.nodeId }, resolveRange(input));
			}),
		/** Limits of the notification rules that watch node resources, drawn as markers on the charts. */
		thresholds: orgProcedure("node", "read").query(({ ctx }) => queryThresholds(ctx.repo)),
		/** Memory promised to each server's services against the memory the server has. */
		capacity: orgProcedure("node", "read").query(({ ctx }) => queryCapacity(ctx.repo)),
		/** Live table: newest heartbeat sample, network rate, phase and restarts of every reporting service. */
		containers: orgProcedure("node", "read")
			.input(z.object({ nodeId: Id.optional() }))
			.query(async ({ ctx, input }) => {
				if (input.nodeId !== undefined) {
					found(await ctx.repo.selectOne(node, eq(node.id, input.nodeId)), "Node");
				}
				return queryContainers(ctx.deps.db, ctx.repo, input.nodeId);
			}),
	}),
	service: router({
		series: orgProcedure("service", "read")
			.input(Range.extend({ serviceId: Id }))
			.query(async ({ ctx, input }) => {
				found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
				return querySeries(
					ctx.deps.db,
					ctx.repo,
					{ serviceId: input.serviceId },
					resolveRange(input),
				);
			}),
	}),
	overview: orgProcedure("service", "read").query(({ ctx }) =>
		buildOverview(ctx.deps.db, ctx.repo),
	),
});
