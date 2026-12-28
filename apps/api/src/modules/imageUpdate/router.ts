import { service } from "@wcws/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { checkServiceImage } from "./service";

/** Merged into the `service` router: the on-demand check of a service that runs a prebuilt image. */
export const serviceImageUpdateRouter = router({
	/**
	 * Ask the service's node now whether the registry serves a different image for the tag than the one it runs, store the
	 * answer and return it. Nothing is pulled. A service that cannot be checked gets the reason as its state.
	 */
	checkImageUpdate: orgProcedure("service", "read")
		.meta({ rateLimit: { name: "service.checkImageUpdate", max: 60, windowSec: 60 } })
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			return checkServiceImage(ctx.deps, svc);
		}),
});
