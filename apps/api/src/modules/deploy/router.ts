import { service } from "@wcws/db";
import { AppError, type DeployTrigger } from "@wcws/shared";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { getDeployEngine } from "./engine";

const Id = z.string().min(1).max(64);
const PullRequest = z.number().int().min(1).max(10_000_000);
const GitRef = z
	.string()
	.min(1)
	.max(255)
	.regex(/^[A-Za-z0-9._/-]+$/, "letters, digits, dot, dash, underscore and slash");
const Commit = z.string().regex(/^[0-9a-f]{7,64}$/i, "a commit hash");

const previewRate = { name: "deploy.preview", max: 20, windowSec: 60 };

/** Preview deployments of a service (one ephemeral service per pull request). */
export const deployRouter = router({
	previews: orgProcedure("service", "read")
		.input(PageInput.extend({ serviceId: Id }))
		.query(async ({ ctx, input }) => {
			found(await ctx.repo.selectOne(service, eq(service.id, input.serviceId)), "Service");
			const rows = await ctx.repo.query(service, {
				where: [
					eq(service.previewOfId, input.serviceId),
					isNotNull(service.previewNumber),
					keysetBefore(service.createdAt, service.id, input.cursor),
				],
				orderBy: [desc(service.createdAt), desc(service.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			return {
				items: page.items.map((r) => ({
					serviceId: r.id,
					name: r.name,
					pullRequest: r.previewNumber,
					ref: r.spec.source.type === "git" ? r.spec.source.ref : null,
					domains: r.spec.domains.map((d) => d.host),
					desiredState: r.desiredState as "running" | "stopped",
					createdAt: iso(r.createdAt),
					updatedAt: iso(r.updatedAt),
				})),
				nextCursor: page.nextCursor,
			};
		}),

	/** Create the preview service for a pull request, or update and redeploy it when it exists. */
	createPreview: orgProcedure("service", "deploy")
		.meta({ rateLimit: previewRate })
		.input(
			z.object({
				serviceId: Id,
				pullRequest: PullRequest,
				ref: GitRef,
				commit: Commit.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const parent = found(
				await ctx.repo.selectOne(service, eq(service.id, input.serviceId)),
				"Service",
			);
			const trigger: DeployTrigger = { type: "manual", userId: ctx.user.id };
			return getDeployEngine().deployPreview({ ...input, trigger }, (tx, q) =>
				audit
					.record(
						ctx,
						{
							action: "service.deploy",
							resourceType: "service",
							resourceId: q.serviceId,
							resourceName: q.serviceName,
							metadata: {
								trigger: "preview",
								parentServiceId: parent.id,
								pullRequest: input.pullRequest,
								deploymentId: q.deploymentId,
							},
						},
						tx,
					)
					.then(() => undefined),
			);
		}),

	/** Tear the preview down (workload and service). NOT_FOUND when the pull request has no preview. */
	removePreview: orgProcedure("service", "delete")
		.input(z.object({ serviceId: Id, pullRequest: PullRequest }))
		.mutation(async ({ ctx, input }) => {
			const parent = found(
				await ctx.repo.selectOne(service, eq(service.id, input.serviceId)),
				"Service",
			);
			const exists = await ctx.repo.selectOne(
				service,
				and(eq(service.previewOfId, parent.id), eq(service.previewNumber, input.pullRequest)),
			);
			if (!exists) throw new AppError("NOT_FOUND", "Preview not found");
			await getDeployEngine().removePreview(input, (tx, removed) =>
				audit
					.record(
						ctx,
						{
							action: "service.delete",
							resourceType: "service",
							resourceId: removed.serviceId,
							resourceName: removed.name,
							metadata: {
								preview: true,
								parentServiceId: parent.id,
								pullRequest: input.pullRequest,
							},
						},
						tx,
					)
					.then(() => undefined),
			);
			return { ok: true as const };
		}),
});
