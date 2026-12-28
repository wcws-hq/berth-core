import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { resolveRange } from "../metrics/service";
import { getView, listHistory, replicaSeries, scaleManually, wakeManually } from "./manual";

const Id = z.string().min(1).max(64);
const manualRate = { name: "autoscale.manual", max: 30, windowSec: 60 } as const;

export const autoscaleRouter = router({
	/** Loop state next to what the node reports: replicas now and wanted, asleep or awake, bounds, pending changes. */
	get: orgProcedure("service", "read")
		.input(z.object({ serviceId: Id }))
		.query(({ ctx, input }) => getView(ctx, input.serviceId)),

	/** Every decision of the loop and every manual or waker change, newest first, with the numbers behind it. */
	history: orgProcedure("service", "read")
		.input(PageInput.extend({ serviceId: Id }))
		.query(({ ctx, input }) => listHistory(ctx, input.serviceId, input)),

	/** The replica count over a time range as a step series, for the overlay on the CPU chart. */
	replicaSeries: orgProcedure("service", "read")
		.input(
			z.object({
				serviceId: Id,
				from: z.iso.datetime({ offset: true }).optional(),
				to: z.iso.datetime({ offset: true }).optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const range = resolveRange(input);
			return { points: await replicaSeries(ctx, input.serviceId, range.fromMs, range.toMs) };
		}),

	/** Set the replica count by hand (0 puts a sleeping-capable service to sleep). Pauses the loop for a while. */
	scale: orgProcedure("service", "deploy")
		.meta({ rateLimit: manualRate })
		.input(z.object({ serviceId: Id, replicas: z.number().int().min(0).max(50) }))
		.mutation(({ ctx, input }) => scaleManually(ctx, input.serviceId, input.replicas)),

	/** Wake a sleeping service now instead of waiting for its first request. */
	wake: orgProcedure("service", "deploy")
		.meta({ rateLimit: manualRate })
		.input(z.object({ serviceId: Id }))
		.mutation(({ ctx, input }) => wakeManually(ctx, input.serviceId)),
});
