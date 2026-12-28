import { randomToken } from "@wcws/crypto";
import { githubApp, gitProvider, toEnvelope } from "@wcws/db";
import { AppError, newId } from "@wcws/shared";
import { desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { forgetInstallationToken } from "../githubApp/token";
import { webhookSetup } from "../webhook/setup";
import { inspectRepository } from "./inspect";
import {
	GIT_KINDS,
	listBranches,
	listRepositories,
	type ProviderCreds,
	validateToken,
} from "./providers";
import {
	BaseUrl,
	checkKindFields,
	decodePage,
	encodePage,
	resolveGitToken,
	servicesUsingProvider,
	toDto,
	tokenAad,
	webhookSecretAad,
} from "./service";

const Id = z.object({ id: z.string().min(1).max(64) });
/** Provider APIs cap pages at 100. */
const ProviderPage = z.object({
	limit: z.number().int().min(1).max(100).default(30),
	cursor: z.string().max(64).optional(),
});

export const gitProviderRouter = router({
	list: orgProcedure("gitProvider", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(gitProvider, {
				where: [keysetBefore(gitProvider.createdAt, gitProvider.id, input.cursor)],
				orderBy: [desc(gitProvider.createdAt), desc(gitProvider.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			const appIds = [
				...new Set(page.items.flatMap((r) => (r.githubAppId ? [r.githubAppId] : []))),
			];
			const apps =
				appIds.length > 0 ? await ctx.repo.select(githubApp, inArray(githubApp.id, appIds)) : [];
			const appNames = new Map(apps.map((a) => [a.id, a.name]));
			return {
				items: page.items.map((r) =>
					toDto(r, r.githubAppId ? (appNames.get(r.githubAppId) ?? null) : null),
				),
				nextCursor: page.nextCursor,
			};
		}),

	/** The token is checked against the provider first; nothing is stored when the provider refuses it. */
	create: orgProcedure("gitProvider", "create")
		.meta({ rateLimit: { name: "gitProvider.create", max: 60, windowSec: 60 } })
		.input(
			z.object({
				name: z.string().trim().min(1).max(64),
				kind: z.enum(GIT_KINDS),
				baseUrl: BaseUrl.optional(),
				username: z.string().trim().min(1).max(256).optional(),
				token: z.string().min(1).max(4096),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			checkKindFields(input);
			const creds: ProviderCreds = {
				kind: input.kind,
				baseUrl: input.baseUrl ?? null,
				username: input.username ?? null,
				token: input.token,
			};
			const { account } = await validateToken(creds);
			return ctx.withTx(async (tx, repo) => {
				const id = newId("gpr");
				const row = await repo.insert(gitProvider, {
					id,
					name: input.name,
					kind: input.kind,
					baseUrl: creds.baseUrl,
					username: creds.username,
					token: toEnvelope(ctx.deps.keyring.encrypt(input.token, tokenAad(id))),
					webhookSecret: toEnvelope(
						ctx.deps.keyring.encrypt(randomToken(32), webhookSecretAad(id)),
					),
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "gitProvider.create",
						resourceType: "gitProvider",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { kind: row.kind, baseUrl: row.baseUrl, account },
					},
					tx,
				);
				return { ...toDto(row), account };
			});
		}),

	delete: orgProcedure("gitProvider", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(gitProvider, eq(gitProvider.id, input.id)),
					"Git provider",
				);
				const users = await servicesUsingProvider(tx, ctx.org.orgId, existing.id);
				if (users.length > 0) {
					throw new AppError("CONFLICT", `Git provider is used by: ${users.join(", ")}`);
				}
				await repo.remove(gitProvider, eq(gitProvider.id, existing.id));
				forgetInstallationToken(existing.id);
				await audit.record(
					ctx,
					{
						action: "gitProvider.delete",
						resourceType: "gitProvider",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { kind: existing.kind, authMode: existing.githubAppId ? "app" : "token" },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	repositories: orgProcedure("gitProvider", "read")
		.meta({ rateLimit: { name: "gitProvider.browse", max: 60, windowSec: 60 } })
		.input(Id.extend(ProviderPage.shape))
		.query(async ({ ctx, input }) => {
			const creds = await resolveGitToken(ctx.deps.db, ctx.deps.keyring, input.id, ctx.org.orgId);
			const page = decodePage(input.cursor);
			const result = await listRepositories(creds, page, input.limit);
			return { items: result.items, nextCursor: result.hasMore ? encodePage(page + 1) : null };
		}),

	branches: orgProcedure("gitProvider", "read")
		.meta({ rateLimit: { name: "gitProvider.browse", max: 60, windowSec: 60 } })
		.input(Id.extend(ProviderPage.shape).extend({ repository: z.string().min(3).max(300) }))
		.query(async ({ ctx, input }) => {
			const creds = await resolveGitToken(ctx.deps.db, ctx.deps.keyring, input.id, ctx.org.orgId);
			const page = decodePage(input.cursor);
			const result = await listBranches(creds, input.repository, page, input.limit);
			return { items: result.items, nextCursor: result.hasMore ? encodePage(page + 1) : null };
		}),

	/**
	 * How to build and run a repository, from the files at its root: a Dockerfile (with its port), a language
	 * Nixpacks understands, or a static site. Reads through the provider with the provider's own token. When
	 * nothing can be detected the answer says so and the caller keeps its default build type.
	 */
	inspectRepository: orgProcedure("gitProvider", "read")
		.meta({ rateLimit: { name: "gitProvider.inspect", max: 30, windowSec: 60 } })
		.input(
			Id.extend({
				repository: z.string().min(3).max(300),
				ref: z.string().min(1).max(255).regex(/^\S+$/, "must not contain spaces"),
			}),
		)
		.query(async ({ ctx, input }) => {
			const creds = await resolveGitToken(ctx.deps.db, ctx.deps.keyring, input.id, ctx.org.orgId);
			return inspectRepository(creds, input.repository, input.ref);
		}),

	/** The only code path that returns the webhook secret. The audit entry is written before decryption. */
	webhookInfo: orgProcedure("gitProvider", "update")
		.meta({ rateLimit: { name: "gitProvider.webhookInfo", max: 30, windowSec: 60 } })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const row = found(
				await ctx.repo.selectOne(gitProvider, eq(gitProvider.id, input.id)),
				"Git provider",
			);
			// The app's own secret and delivery address are managed by GitHub; nothing for a person to copy.
			if (row.githubAppId) {
				throw new AppError(
					"BAD_REQUEST",
					"Webhooks of a GitHub App provider are automatic. There is nothing to set up.",
				);
			}
			await audit.record(ctx, {
				action: "gitProvider.reveal_webhook",
				resourceType: "gitProvider",
				resourceId: row.id,
				resourceName: row.name,
			});
			return {
				url: `${ctx.deps.config.baseUrl}/hooks/git/${row.id}`,
				secret: ctx.deps.keyring.decrypt(row.webhookSecret, webhookSecretAad(row.id)),
				...webhookSetup(row.kind),
			};
		}),
});
