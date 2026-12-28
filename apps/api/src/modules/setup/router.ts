import { isSetupComplete } from "@wcws/db";
import { SLUG_RE } from "@wcws/shared";
import { z } from "zod";
import { publicProcedure, router } from "../../trpc";
import { slugFromName } from "../../util";
import { completeSetup } from "./service";

export const PasswordSchema = z.string().min(12, "at least 12 characters").max(128);

export const setupRouter = router({
	status: publicProcedure.query(async ({ ctx }) => ({
		needsSetup: !(await isSetupComplete(ctx.deps.db)),
	})),

	complete: publicProcedure
		.meta({ rateLimit: { name: "setup", max: 5, windowSec: 60 } })
		.input(
			z.object({
				token: z.string().min(8).max(256),
				name: z.string().trim().min(1).max(100),
				email: z
					.email()
					.max(254)
					.transform((e) => e.toLowerCase()),
				password: PasswordSchema,
				organizationName: z.string().trim().min(1).max(80),
				organizationSlug: z.string().regex(SLUG_RE).optional(),
			}),
		)
		.mutation(({ ctx, input }) =>
			completeSetup(ctx, {
				...input,
				organizationSlug: input.organizationSlug ?? (slugFromName(input.organizationName) || "org"),
			}),
		),
});
