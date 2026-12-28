import { service } from "@wcws/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { startImageScan } from "./service";

/** Merged into the `service` router: the on-demand vulnerability scan of a service's image. */
export const serviceImageScanRouter = router({
	/**
	 * Start a scan of the image the service runs and return at once with state `scanning`; the node takes minutes and
	 * the page polls. It needs `service:update` because it spends the node's time, disk and bandwidth, and it is audited.
	 */
	scanImage: orgProcedure("service", "update")
		.meta({ rateLimit: { name: "service.scanImage", max: 10, windowSec: 60 } })
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const svc = found(await ctx.repo.selectOne(service, eq(service.id, input.id)), "Service");
			await audit.record(ctx, {
				action: "service.scan_image",
				resourceType: "service",
				resourceId: svc.id,
				resourceName: svc.name,
			});
			return (await startImageScan(ctx.deps, svc)).view;
		}),
});
