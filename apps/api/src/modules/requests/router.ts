import { orgProcedure, router } from "../../trpc";
import {
	listRecent,
	querySeries,
	querySummary,
	RangeInput,
	RecentInput,
	ScopeInput,
} from "./service";

/**
 * Traffic through the edge proxy, read from the access log the agents ship. Request paths and client networks
 * are operational data about visitors, so reading them needs `logs:read` like any other log.
 */
export const requestsRouter = router({
	summary: orgProcedure("logs", "read")
		.input(ScopeInput.extend(RangeInput.shape))
		.query(({ ctx, input }) => querySummary(ctx.deps.db, ctx.repo, input.serviceId, input)),

	series: orgProcedure("logs", "read")
		.input(ScopeInput.extend(RangeInput.shape))
		.query(({ ctx, input }) => querySeries(ctx.deps.db, ctx.repo, input.serviceId, input)),

	recent: orgProcedure("logs", "read")
		.input(RecentInput)
		.query(({ ctx, input }) => listRecent(ctx.deps.db, ctx.repo, input)),
});
