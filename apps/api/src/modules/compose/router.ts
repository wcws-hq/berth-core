import { composeStack, service } from "@wcws/db";
import { slug } from "@wcws/shared";
import { count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import { iso } from "../../util";
import {
	createStack,
	deleteStack,
	diffStackSource,
	previewStack,
	redeployStack,
	stackDetail,
} from "./operations";
import { ComposeSourceInput, ComposeSourceUpdate, EnvTextInput } from "./source";

const Id = z.object({ id: z.string().min(1).max(64) });
const EnvId = z.string().min(1).max(64);

const StackTarget = z.object({
	environmentId: EnvId,
	name: z.string().trim().min(1).max(80),
	nodeId: EnvId,
	source: ComposeSourceInput,
	envText: EnvTextInput.default(""),
	/** Prefix of every service name. Omitted: the stack name. `null`: the compose names as they are. */
	namePrefix: slug.nullable().optional(),
});

const heavy = { name: "compose.apply", max: 60, windowSec: 60 };
const read = { name: "compose.read", max: 60, windowSec: 60 };

export const composeRouter = router({
	list: orgProcedure("service", "read")
		.input(PageInput.extend({ environmentId: EnvId.optional() }))
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(composeStack, {
				where: [
					input.environmentId ? eq(composeStack.environmentId, input.environmentId) : undefined,
					keysetBefore(composeStack.createdAt, composeStack.id, input.cursor),
				],
				orderBy: [desc(composeStack.createdAt), desc(composeStack.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			const counts = new Map<string, number>();
			for (const r of page.items) {
				const n = (
					await ctx.deps.db
						.select({ n: count() })
						.from(service)
						.where(ctx.repo.where(service, eq(service.stackId, r.id)))
				)[0]?.n;
				counts.set(r.id, n ?? 0);
			}
			return {
				items: page.items.map((r) => ({
					id: r.id,
					environmentId: r.environmentId,
					name: r.name,
					slug: r.slug,
					sourceKind: r.sourceKind as "paste" | "git",
					serviceCount: counts.get(r.id) ?? 0,
					createdAt: iso(r.createdAt),
					updatedAt: iso(r.updatedAt),
				})),
				nextCursor: page.nextCursor,
			};
		}),

	get: orgProcedure("service", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const { stack, services, byService, envText } = await stackDetail(ctx, input.id);
			return {
				id: stack.id,
				environmentId: stack.environmentId,
				name: stack.name,
				slug: stack.slug,
				namePrefix: stack.namePrefix,
				nodeId: stack.nodeId,
				sourceKind: stack.sourceKind as "paste" | "git",
				git: stack.git
					? {
							gitProviderId: stack.git.gitProviderId,
							repoUrl: stack.git.repoUrl,
							ref: stack.git.ref,
							composePath: stack.git.composePath,
						}
					: null,
				yaml: stack.yaml,
				/** Credential values are masked; saving the text with the marker keeps the stored value. */
				envText,
				managedSecrets: stack.managedSecrets,
				createdAt: iso(stack.createdAt),
				updatedAt: iso(stack.updatedAt),
				services: services.map((s) => {
					const latest = byService.get(s.id);
					return {
						id: s.id,
						name: s.name,
						desiredState: s.desiredState as "running" | "stopped",
						nodeId: s.nodeId,
						source:
							s.spec.source.type === "image"
								? ({ type: "image", image: s.spec.source.image } as const)
								: s.spec.source.type === "upload"
									? ({ type: "upload", uploadId: s.spec.source.uploadId } as const)
									: ({
											type: "git",
											repoUrl: s.spec.source.repoUrl,
											ref: s.spec.source.ref,
										} as const),
						latestDeployment: latest
							? {
									id: latest.id,
									status: latest.status,
									error: latest.error,
									queuedAt: iso(latest.queuedAt),
									finishedAt: latest.finishedAt ? iso(latest.finishedAt) : null,
								}
							: null,
					};
				}),
			};
		}),

	/** Reads and converts a compose file without storing anything: services, order, variables and every warning. */
	preview: orgProcedure("service", "create")
		.meta({ rateLimit: read })
		.input(StackTarget)
		.mutation(({ ctx, input }) => previewStack(ctx, { ...input, namePrefix: input.namePrefix })),

	/**
	 * Creates the stack, its secrets and every service in one transaction (policy is evaluated per service;
	 * one rejection rolls everything back), then deploys in dependency order unless `deploy` is false.
	 */
	create: orgProcedure("service", "create")
		.meta({ rateLimit: heavy })
		.input(StackTarget.extend({ deploy: z.boolean().default(true) }))
		.mutation(({ ctx, input }) => createStack(ctx, input)),

	/** What a redeploy would change, compared with the services the stack owns now. Writes nothing. */
	diff: orgProcedure("service", "update")
		.meta({ rateLimit: read })
		.input(Id.extend({ source: ComposeSourceUpdate.optional(), envText: EnvTextInput.optional() }))
		.mutation(({ ctx, input }) => diffStackSource(ctx, input)),

	/**
	 * Re-reads the source, applies the changes (new services, changed specs as new revisions, secrets) and
	 * deploys every service in dependency order. Services that left the file stay running unless `prune`.
	 */
	redeploy: orgProcedure("service", "update")
		.meta({ rateLimit: heavy })
		.input(
			Id.extend({
				source: ComposeSourceUpdate.optional(),
				envText: EnvTextInput.optional(),
				prune: z.boolean().default(false),
				deploy: z.boolean().default(true),
			}),
		)
		.mutation(({ ctx, input }) => redeployStack(ctx, input)),

	delete: orgProcedure("service", "delete")
		.input(
			Id.extend({ purgeVolumes: z.boolean().default(false), force: z.boolean().default(false) }),
		)
		.mutation(({ ctx, input }) => deleteStack(ctx, input)),
});
