import { gitProvider, webhookDelivery } from "@wcws/db";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";

export const webhookRouter = router({
	/** Recent deliveries of one git provider, newest first. Payload contents are never stored. */
	deliveries: orgProcedure("gitProvider", "read")
		.input(PageInput.extend({ gitProviderId: z.string().min(1).max(64) }))
		.query(async ({ ctx, input }) => {
			found(
				await ctx.repo.selectOne(gitProvider, eq(gitProvider.id, input.gitProviderId)),
				"Git provider",
			);
			const rows = await ctx.repo.query(webhookDelivery, {
				where: [
					eq(webhookDelivery.gitProviderId, input.gitProviderId),
					keysetBefore(webhookDelivery.receivedAt, webhookDelivery.id, input.cursor),
				],
				orderBy: [desc(webhookDelivery.receivedAt), desc(webhookDelivery.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.receivedAt, r.id));
			return {
				items: page.items.map((r) => ({
					id: r.id,
					deliveryId: r.deliveryId,
					event: r.event,
					status: r.status as "received" | "processed" | "ignored" | "failed",
					error: r.error,
					receivedAt: iso(r.receivedAt),
				})),
				nextCursor: page.nextCursor,
			};
		}),
});
