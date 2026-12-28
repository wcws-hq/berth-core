import { project, projectTag, tag } from "@wcws/db";
import { AppError, MAX_TAGS_PER_PROJECT, newId, TagColorSchema, TagNameSchema } from "@wcws/shared";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";
import { assertTagNameFree, MAX_TAGS_PER_ORG, toTagRef } from "./service";

const Id = z.object({ id: z.string().min(1).max(64) });

const toDto = (r: typeof tag.$inferSelect, projectCount: number) => ({
	...toTagRef(r),
	projectCount,
	createdAt: iso(r.createdAt),
});

export const tagRouter = router({
	list: orgProcedure("project", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select({
					t: tag,
					// Qualified by hand: drizzle renders a bare "id" here and it would bind to the inner table.
					projectCount: sql<number>`(select count(*)::int from "project_tag" as "pt" where "pt"."tag_id" = "tag"."id")`,
				})
				.from(tag)
				.where(ctx.repo.where(tag, keysetBefore(tag.createdAt, tag.id, input.cursor)))
				.orderBy(desc(tag.createdAt), desc(tag.id))
				.limit(input.limit + 1);
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.t.createdAt, r.t.id));
			return {
				items: page.items.map((r) => toDto(r.t, r.projectCount)),
				nextCursor: page.nextCursor,
			};
		}),

	create: orgProcedure("project", "update")
		.input(z.object({ name: TagNameSchema, color: TagColorSchema }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const total = (await tx.select({ n: count() }).from(tag).where(repo.where(tag)))[0]?.n ?? 0;
				if (total >= MAX_TAGS_PER_ORG) {
					throw new AppError(
						"CONFLICT",
						`An organization can have at most ${MAX_TAGS_PER_ORG} tags`,
					);
				}
				await assertTagNameFree(tx, repo, input.name);
				const row = await repo.insert(tag, {
					id: newId("tag"),
					name: input.name,
					color: input.color,
				});
				await audit.record(
					ctx,
					{
						action: "project.tag",
						resourceType: "tag",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { op: "create", color: row.color },
					},
					tx,
				);
				return toDto(row, 0);
			}),
		),

	update: orgProcedure("project", "update")
		.input(Id.extend({ name: TagNameSchema.optional(), color: TagColorSchema.optional() }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(await repo.selectOne(tag, eq(tag.id, input.id)), "Tag");
				if (input.name !== undefined) {
					await assertTagNameFree(tx, repo, input.name, existing.id);
				}
				const [row] = await repo.update(
					tag,
					{
						...(input.name !== undefined ? { name: input.name } : {}),
						...(input.color !== undefined ? { color: input.color } : {}),
					},
					eq(tag.id, existing.id),
				);
				const updated = found(row, "Tag");
				await audit.record(
					ctx,
					{
						action: "project.tag",
						resourceType: "tag",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: {
							op: "update",
							changed: Object.keys(input).filter((k) => k !== "id"),
							previousName: existing.name,
						},
					},
					tx,
				);
				const projectCount =
					(
						await tx
							.select({ n: count() })
							.from(projectTag)
							.where(
								and(eq(projectTag.organizationId, ctx.org.orgId), eq(projectTag.tagId, updated.id)),
							)
					)[0]?.n ?? 0;
				return toDto(updated, projectCount);
			}),
		),

	/** Removes the tag from every project it was assigned to (the assignments cascade). */
	delete: orgProcedure("project", "update")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(await repo.selectOne(tag, eq(tag.id, input.id)), "Tag");
				const projectCount =
					(
						await tx
							.select({ n: count() })
							.from(projectTag)
							.where(
								and(
									eq(projectTag.organizationId, ctx.org.orgId),
									eq(projectTag.tagId, existing.id),
								),
							)
					)[0]?.n ?? 0;
				await repo.remove(tag, eq(tag.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "project.tag",
						resourceType: "tag",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { op: "delete", projectCount },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	/** Replaces the tags of one project with exactly `tagIds` (empty clears them). */
	setProjectTags: orgProcedure("project", "update")
		.input(
			z.object({
				projectId: z.string().min(1).max(64),
				tagIds: z.array(z.string().min(1).max(64)).max(MAX_TAGS_PER_PROJECT),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				// Serialise concurrent replacements of one project's tags.
				const [locked] = await tx
					.select()
					.from(project)
					.where(repo.where(project, eq(project.id, input.projectId)))
					.for("update");
				const proj = found(locked, "Project");
				const ids = [...new Set(input.tagIds)];
				const tags = ids.length === 0 ? [] : await repo.select(tag, inArray(tag.id, ids));
				if (tags.length !== ids.length) throw new AppError("NOT_FOUND", "Tag not found");
				await repo.remove(projectTag, eq(projectTag.projectId, proj.id));
				for (const t of tags) {
					await repo.insert(projectTag, { projectId: proj.id, tagId: t.id });
				}
				await audit.record(
					ctx,
					{
						action: "project.tag",
						resourceType: "project",
						resourceId: proj.id,
						resourceName: proj.name,
						metadata: { op: "assign", tags: tags.map((t) => t.name) },
					},
					tx,
				);
				return {
					projectId: proj.id,
					tags: tags.map(toTagRef).sort((a, b) => a.name.localeCompare(b.name)),
				};
			}),
		),
});
