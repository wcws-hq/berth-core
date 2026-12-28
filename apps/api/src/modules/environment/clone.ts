import { environment, project, service } from "@wcws/db";
import { AppError, newId, slug } from "@wcws/shared";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { audit, orgProcedure, router } from "../../trpc";
import { found, slugFromName } from "../../util";
import { type CloneResult, cloneServiceInto, usableNodeIds } from "../service/clone";
import { recordPolicyViolation } from "../template/provision";
import { assertPodSecurityAllowed, toDto } from "./router";

/** One transaction creates every copy, so the number of services is bounded. */
const MAX_CLONED_SERVICES = 200;

export const environmentCloneRouter = router({
	/**
	 * Copies an environment (same pod security profile) into the same or another project and, unless
	 * `includeServices` is false, every non-preview service in it. All or nothing: policy is evaluated
	 * per service and one rejection rolls the whole clone back. Secret values are not copied; services
	 * whose secrets the new environment lacks are created and flagged `needsSecrets`. Nothing is deployed.
	 */
	clone: orgProcedure("environment", "create")
		.input(
			z.object({
				id: z.string().min(1).max(64),
				name: z.string().trim().min(1).max(80),
				slug: slug.optional(),
				projectId: z.string().min(1).max(64).optional(),
				includeServices: z.boolean().default(true),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			if (input.includeServices && !ctx.perms.has("service:create")) {
				throw new AppError("FORBIDDEN", "You do not have permission to do this");
			}
			try {
				return await ctx.withTx(async (tx, repo) => {
					const source = found(
						await repo.selectOne(environment, eq(environment.id, input.id)),
						"Environment",
					);
					const projectId = input.projectId ?? source.projectId;
					found(await repo.selectOne(project, eq(project.id, projectId)), "Project");
					const level = source.podSecurity === "baseline" ? "baseline" : "restricted";
					await assertPodSecurityAllowed(ctx, level);
					const envSlug = input.slug ?? (slugFromName(input.name) || "env");
					if (
						await repo.selectOne(
							environment,
							and(eq(environment.projectId, projectId), eq(environment.slug, envSlug)),
						)
					) {
						throw new AppError("CONFLICT", `An environment with slug ${envSlug} already exists`);
					}
					const created = await repo.insert(environment, {
						id: newId("env"),
						projectId,
						name: input.name,
						slug: envSlug,
						podSecurity: level,
						createdBy: ctx.user.id,
					});

					const results: CloneResult[] = [];
					if (input.includeServices) {
						const sources = await repo.query(service, {
							where: [eq(service.environmentId, source.id), isNull(service.previewOfId)],
							orderBy: [asc(service.createdAt), asc(service.id)],
							limit: MAX_CLONED_SERVICES + 1,
						});
						if (sources.length > MAX_CLONED_SERVICES) {
							throw new AppError(
								"CONFLICT",
								`The environment has more than ${MAX_CLONED_SERVICES} services; clone it without services`,
							);
						}
						const usableNodes = await usableNodeIds(repo);
						const fallbackNodes = sources.map((s) => s.nodeId);
						// Databases go first: a copied app's database link must find its database in the new environment.
						const databasesFirst = [...sources].sort(
							(a, b) => Number(a.kind !== "database") - Number(b.kind !== "database"),
						);
						for (const s of databasesFirst) {
							try {
								results.push(
									await cloneServiceInto(ctx, tx, repo, s, {
										environmentId: created.id,
										name: s.name,
										allowMissingSecrets: true,
										usableNodes,
										fallbackNodes,
									}),
								);
							} catch (error) {
								if (error instanceof AppError && error.code === "POLICY_VIOLATION") {
									throw new AppError(
										error.code,
										`Service ${s.name}: ${error.message}`,
										error.details,
									);
								}
								throw error;
							}
						}
					}

					await audit.record(
						ctx,
						{
							action: "environment.clone",
							resourceType: "environment",
							resourceId: created.id,
							resourceName: created.name,
							metadata: {
								sourceEnvironmentId: source.id,
								projectId,
								includeServices: input.includeServices,
								services: results.map((r) => ({
									name: r.name,
									renamedDomains: r.domainClashes.length,
									missingSecrets: r.missingSecrets,
								})),
							},
						},
						tx,
					);
					return { environment: toDto(created), services: results };
				});
			} catch (error) {
				await recordPolicyViolation(ctx, "environment.clone", input.name, error);
				throw error;
			}
		}),
});
