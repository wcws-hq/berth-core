import { githubApp } from "@wcws/db";
import { newId } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { buildManifest, installPageUrl, manifestPostUrl, toAppDto } from "./service";
import { issueState } from "./state";

/** GitHub account and organization logins: letters, digits and single hyphens, at most 39 characters. */
const GithubLogin = z
	.string()
	.trim()
	.regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "must be a GitHub organization login");

export const githubAppRouter = router({
	list: orgProcedure("gitProvider", "read").query(async ({ ctx }) => {
		const rows = await ctx.repo.query(githubApp, {
			orderBy: [desc(githubApp.createdAt), desc(githubApp.id)],
			limit: 100,
		});
		return { items: rows.map(toAppDto) };
	}),

	/** Everything the browser needs to post the manifest to GitHub. Nothing is stored until GitHub calls back. */
	startManifest: orgProcedure("gitProvider", "create")
		.meta({ rateLimit: { name: "githubApp.start", max: 60, windowSec: 60 } })
		.input(z.object({ organization: GithubLogin.optional() }))
		.mutation(({ ctx, input }) => {
			const githubAppId = newId("gha");
			const state = issueState(ctx.deps.keyring, {
				purpose: "manifest",
				organizationId: ctx.org.orgId,
				userId: ctx.user.id,
				githubAppId,
			});
			return {
				postUrl: manifestPostUrl(input.organization),
				manifest: JSON.stringify(buildManifest(ctx.deps.config.baseUrl, githubAppId)),
				state,
			};
		}),

	/** Install an app Berth already has on another account, without creating the app again. */
	installUrl: orgProcedure("gitProvider", "create")
		.meta({ rateLimit: { name: "githubApp.start", max: 60, windowSec: 60 } })
		.input(z.object({ githubAppId: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const app = found(
				await ctx.repo.selectOne(githubApp, eq(githubApp.id, input.githubAppId)),
				"GitHub App",
			);
			const state = issueState(ctx.deps.keyring, {
				purpose: "install",
				organizationId: ctx.org.orgId,
				userId: ctx.user.id,
				githubAppId: app.id,
			});
			return { url: installPageUrl(app.slug, state) };
		}),
});
