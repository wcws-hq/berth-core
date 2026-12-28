import { z } from "zod";
import { orgProcedure, publicProcedure, router } from "../../trpc";
import { PasswordSchema } from "../setup/router";
import { checkResetLink, createResetLink, redeemResetLink } from "./service";

/** The whole token as the link carries it: `<id>.<secret>`. Length-capped so junk never reaches the database. */
const TokenSchema = z.string().min(20).max(256);

export const passwordResetRouter = router({
	/** An administrator creates a one-time link for a member. The link is returned once and never stored. */
	create: orgProcedure("member", "reset_password")
		.meta({ rateLimit: { name: "passwordReset.create", max: 20, windowSec: 600 } })
		.input(z.object({ userId: z.string().min(1).max(64) }))
		.mutation(({ ctx, input }) => createResetLink(ctx, input.userId)),

	/**
	 * Is the link still usable? Lets the page say so before anyone types a password. A mutation on purpose:
	 * a query would put the token in the URL of a GET request, and so in access logs.
	 */
	check: publicProcedure
		.meta({ rateLimit: { name: "passwordReset.check", max: 30, windowSec: 600 } })
		.input(z.object({ token: TokenSchema }))
		.mutation(({ ctx, input }) => checkResetLink(ctx, input.token)),

	/** Spend the link: sets the password and ends every session. The person then signs in as usual. */
	redeem: publicProcedure
		.meta({ rateLimit: { name: "passwordReset.redeem", max: 10, windowSec: 600 } })
		.input(z.object({ token: TokenSchema, password: PasswordSchema }))
		.mutation(({ ctx, input }) => redeemResetLink(ctx, input)),
});
