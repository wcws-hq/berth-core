import { environment, project, projectTag, service } from "@wcws/db";
import { AppError, MAX_TAGS_PER_PROJECT, newId, slug } from "@wcws/shared";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso, slugFromName } from "../../util";
import { type TagRef, tagsByProject } from "../tag/service";

const toDto = (
	r: typeof project.$inferSelect,
	environmentCount?: number,
	tags?: readonly TagRef[],
) => ({
	id: r.id,
	name: r.name,
	slug: r.slug,
	description: r.description,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
	...(environmentCount === undefined ? {} : { environmentCount }),
	...(tags === undefined ? {} : { tags: [...tags] }),
});

const Id = z.object({ id: z.string().min(1).max(64) });

export const projectRouter = router({
	/** `tagIds` keeps the projects that carry at least one of the listed tags. */
	list: orgProcedure("project", "read")
		.input(
			PageInput.extend({
				tagIds: z.array(z.string().min(1).max(64)).max(MAX_TAGS_PER_PROJECT).optional(),
			}),
		)
		.query(async ({ ctx, input }) => {
			const tagged =
				input.tagIds && input.tagIds.length > 0
					? inArray(
							project.id,
							ctx.deps.db
								.select({ id: projectTag.projectId })
								.from(projectTag)
								.where(
									and(
										eq(projectTag.organizationId, ctx.org.orgId),
										inArray(projectTag.tagId, input.tagIds),
									),
								),
						)
					: undefined;
			const rows = await ctx.deps.db
				.select({
					p: project,
					// Columns are qualified by hand: drizzle renders them bare here, and a bare "id" would bind to the inner table.
					environmentCount: sql<number>`(select count(*)::int from "environment" as "e" where "e"."project_id" = "project"."id")`,
				})
				.from(project)
				.where(
					ctx.repo.where(
						project,
						tagged,
						keysetBefore(project.createdAt, project.id, input.cursor),
					),
				)
				.orderBy(desc(project.createdAt), desc(project.id))
				.limit(input.limit + 1);
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.p.createdAt, r.p.id));
			const tags = await tagsByProject(
				ctx.deps.db,
				ctx.org.orgId,
				page.items.map((r) => r.p.id),
			);
			return {
				items: page.items.map((r) => toDto(r.p, r.environmentCount, tags.get(r.p.id) ?? [])),
				nextCursor: page.nextCursor,
			};
		}),

	get: orgProcedure("project", "read")
		.input(Id)
		.query(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(project, eq(project.id, input.id)), "Project");
			const tags = await tagsByProject(ctx.deps.db, ctx.org.orgId, [row.id]);
			return toDto(row, undefined, tags.get(row.id) ?? []);
		}),

	create: orgProcedure("project", "create")
		.input(
			z.object({
				name: z.string().trim().min(1).max(80),
				slug: slug.optional(),
				description: z.string().max(500).default(""),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const projectSlug = input.slug ?? (slugFromName(input.name) || "project");
				const row = await repo.insert(project, {
					id: newId("prj"),
					name: input.name,
					slug: projectSlug,
					description: input.description,
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "project.create",
						resourceType: "project",
						resourceId: row.id,
						resourceName: row.name,
					},
					tx,
				);
				return toDto(row);
			}),
		),

	/**
	 * A project and its first environment in one transaction, so the guided flow never leaves a project without a
	 * place to deploy into. Both permissions are required: a caller who could only create the project would
	 * have to stop half way. Audit entries are the same two a separate project and environment would write.
	 */
	createWithEnvironment: orgProcedure("project", "create")
		.input(
			z.object({
				name: z.string().trim().min(1).max(80),
				slug: slug.optional(),
				description: z.string().max(500).default(""),
				environmentName: z.string().trim().min(1).max(80).default("production"),
			}),
		)
		.mutation(({ ctx, input }) => {
			if (!ctx.perms.has("environment:create")) {
				throw new AppError("FORBIDDEN", "You do not have permission to do this");
			}
			return ctx.withTx(async (tx, repo) => {
				const projectRow = await repo.insert(project, {
					id: newId("prj"),
					name: input.name,
					slug: input.slug ?? (slugFromName(input.name) || "project"),
					description: input.description,
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "project.create",
						resourceType: "project",
						resourceId: projectRow.id,
						resourceName: projectRow.name,
					},
					tx,
				);
				const environmentRow = await repo.insert(environment, {
					id: newId("env"),
					projectId: projectRow.id,
					name: input.environmentName,
					slug: slugFromName(input.environmentName) || "env",
					podSecurity: "restricted",
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "environment.create",
						resourceType: "environment",
						resourceId: environmentRow.id,
						resourceName: environmentRow.name,
						metadata: { projectId: projectRow.id },
					},
					tx,
				);
				return {
					project: toDto(projectRow),
					environment: {
						id: environmentRow.id,
						projectId: environmentRow.projectId,
						name: environmentRow.name,
						slug: environmentRow.slug,
					},
				};
			});
		}),

	/** The slug is immutable: it is part of every container and namespace name. */
	update: orgProcedure("project", "update")
		.input(
			Id.extend({
				name: z.string().trim().min(1).max(80).optional(),
				description: z.string().max(500).optional(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const [row] = await repo.update(
					project,
					{
						...(input.name !== undefined ? { name: input.name } : {}),
						...(input.description !== undefined ? { description: input.description } : {}),
						updatedAt: new Date(),
					},
					eq(project.id, input.id),
				);
				const updated = found(row, "Project");
				await audit.record(
					ctx,
					{
						action: "project.update",
						resourceType: "project",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: { changed: Object.keys(input).filter((k) => k !== "id") },
					},
					tx,
				);
				return toDto(updated);
			}),
		),

	/** Refuses while services exist; delete them first so no workload is orphaned on a node. */
	delete: orgProcedure("project", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(await repo.selectOne(project, eq(project.id, input.id)), "Project");
				const services = (
					await tx
						.select({ n: count() })
						.from(service)
						.innerJoin(environment, eq(environment.id, service.environmentId))
						.where(
							and(
								eq(service.organizationId, ctx.org.orgId),
								eq(environment.projectId, existing.id),
							),
						)
				)[0]?.n;
				if (services)
					throw new AppError("CONFLICT", `Delete the project's ${services} service(s) first`);
				await repo.remove(project, eq(project.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "project.delete",
						resourceType: "project",
						resourceId: existing.id,
						resourceName: existing.name,
					},
					tx,
				);
				return { ok: true as const };
			}),
		),
});
