import { type DbOrTx, project, projectTag, type ScopedRepo, tag } from "@wcws/db";
import { AppError, type TagColor, TagColorSchema } from "@wcws/shared";
import { and, count, eq, inArray, ne, sql } from "drizzle-orm";

/** An organization may define this many tags in total, so one request always loads all of them. */
export const MAX_TAGS_PER_ORG = 200;

export type TagRef = { id: string; name: string; color: TagColor };

/** The stored colour is validated on write; a row that somehow holds another value renders as slate. */
const colorOf = (value: string): TagColor => {
	const parsed = TagColorSchema.safeParse(value);
	return parsed.success ? parsed.data : "slate";
};

export const toTagRef = (r: Pick<typeof tag.$inferSelect, "id" | "name" | "color">): TagRef => ({
	id: r.id,
	name: r.name,
	color: colorOf(r.color),
});

/** Tags of several projects in one query (name order), keyed by project id. Org filtered. */
export async function tagsByProject(
	db: DbOrTx,
	organizationId: string,
	projectIds: readonly string[],
): Promise<Map<string, TagRef[]>> {
	const out = new Map<string, TagRef[]>();
	if (projectIds.length === 0) return out;
	const rows = await db
		.select({ projectId: projectTag.projectId, id: tag.id, name: tag.name, color: tag.color })
		.from(projectTag)
		.innerJoin(tag, eq(tag.id, projectTag.tagId))
		.innerJoin(project, eq(project.id, projectTag.projectId))
		.where(
			and(
				eq(projectTag.organizationId, organizationId),
				eq(tag.organizationId, organizationId),
				eq(project.organizationId, organizationId),
				inArray(projectTag.projectId, [...projectIds]),
			),
		)
		.orderBy(tag.name, tag.id);
	for (const r of rows) out.set(r.projectId, [...(out.get(r.projectId) ?? []), toTagRef(r)]);
	return out;
}

/** Tag names are unique per organization ignoring case (the unique index alone is case sensitive). */
export async function assertTagNameFree(
	db: DbOrTx,
	repo: ScopedRepo,
	name: string,
	exceptId?: string,
): Promise<void> {
	const clash = (
		await db
			.select({ n: count() })
			.from(tag)
			.where(
				repo.where(
					tag,
					sql`lower(${tag.name}) = lower(${name})`,
					exceptId ? ne(tag.id, exceptId) : undefined,
				),
			)
	)[0]?.n;
	if (clash) throw new AppError("CONFLICT", `A tag named ${name} already exists`);
}
