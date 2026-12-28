import { type StatusPageGroup, statusPage } from "@wcws/db";
import {
	AppError,
	MAX_STATUS_COMPONENTS,
	MAX_STATUS_GROUPS,
	newId,
	STATUS_HISTORY_DAYS_DEFAULT,
	STATUS_HISTORY_DAYS_MAX,
	StatusSlugSchema,
} from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, type PageInput, toPage } from "../../pagination";
import { audit, type OrgContext } from "../../trpc";
import { found, iso } from "../../util";
import { assertChecksOwned } from "./checks";
import { dropStatusCache } from "./public";
import { buildStatusView, type PublicStatusView } from "./status-view";

const Id = z.string().min(1).max(64);

const ComponentSchema = z.object({ checkId: Id, name: z.string().trim().min(1).max(80) });
const GroupSchema = z.object({
	id: z.string().min(1).max(32).optional(),
	name: z.string().trim().min(1).max(80),
	components: z.array(ComponentSchema).max(MAX_STATUS_COMPONENTS),
});

const GroupsSchema = z
	.array(GroupSchema)
	.max(MAX_STATUS_GROUPS)
	.superRefine((groups, ctx) => {
		const all = groups.flatMap((g) => g.components.map((c) => c.checkId));
		if (all.length > MAX_STATUS_COMPONENTS) {
			ctx.addIssue({
				code: "custom",
				message: `A page can show at most ${MAX_STATUS_COMPONENTS} components.`,
			});
		}
		if (new Set(all).size !== all.length) {
			ctx.addIssue({ code: "custom", message: "A check can be shown on a page only once." });
		}
	});

const FIELD_SHAPE = {
	slug: StatusSlugSchema,
	title: z.string().trim().min(1).max(80),
	description: z.string().trim().max(500).nullable(),
	hideLatency: z.boolean(),
	historyDays: z.number().int().min(1).max(STATUS_HISTORY_DAYS_MAX),
	groups: GroupsSchema,
};

/** A new page is unpublished: publishing is its own permission and its own call. */
export const StatusPageCreateInput = z.object({
	...FIELD_SHAPE,
	description: FIELD_SHAPE.description.default(null),
	hideLatency: FIELD_SHAPE.hideLatency.default(false),
	historyDays: FIELD_SHAPE.historyDays.default(STATUS_HISTORY_DAYS_DEFAULT),
	groups: FIELD_SHAPE.groups.default([]),
});

export const StatusPageUpdateInput = z.object({ id: Id, ...FIELD_SHAPE }).partial({
	slug: true,
	title: true,
	description: true,
	hideLatency: true,
	historyDays: true,
	groups: true,
});

/** What the editor previews: the fields of a page, saved or not. */
export const StatusPagePreviewInput = z.object({
	title: FIELD_SHAPE.title,
	description: FIELD_SHAPE.description,
	hideLatency: FIELD_SHAPE.hideLatency,
	historyDays: FIELD_SHAPE.historyDays,
	groups: FIELD_SHAPE.groups,
});

type PageRow = typeof statusPage.$inferSelect;

const toDto = (r: PageRow) => ({
	id: r.id,
	slug: r.slug,
	title: r.title,
	description: r.description,
	published: r.published,
	hideLatency: r.hideLatency,
	historyDays: r.historyDays,
	groups: r.groups,
	/** Path of the public page on this instance. */
	path: `/status/${r.slug}`,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

/** Give groups an id (kept across edits so a page can be reordered) and drop nothing else. */
const withGroupIds = (groups: z.infer<typeof GroupsSchema>): StatusPageGroup[] =>
	groups.map((g) => ({
		id: g.id ?? newId("stp").slice(4, 12),
		name: g.name,
		components: g.components,
	}));

async function assertSlugFree(ctx: OrgContext, slug: string, exceptId?: string): Promise<void> {
	const [taken] = await ctx.deps.db
		.select({ id: statusPage.id })
		.from(statusPage)
		.where(eq(statusPage.slug, slug))
		.limit(1);
	if (taken && taken.id !== exceptId) {
		throw new AppError("CONFLICT", "This address is already taken. Choose another.");
	}
}

export async function listStatusPages(ctx: OrgContext, input: PageInput) {
	const rows = await ctx.repo.query(statusPage, {
		where: [keysetBefore(statusPage.createdAt, statusPage.id, input.cursor)],
		orderBy: [desc(statusPage.createdAt), desc(statusPage.id)],
		limit: input.limit + 1,
	});
	const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
	return { items: page.items.map(toDto), nextCursor: page.nextCursor };
}

export async function getStatusPage(ctx: OrgContext, id: string) {
	return toDto(found(await ctx.repo.selectOne(statusPage, eq(statusPage.id, id)), "Status page"));
}

export async function createStatusPage(
	ctx: OrgContext,
	input: z.infer<typeof StatusPageCreateInput>,
) {
	await assertSlugFree(ctx, input.slug);
	await assertChecksOwned(
		ctx,
		input.groups.flatMap((g) => g.components.map((c) => c.checkId)),
		true,
	);
	const row = await ctx.withTx(async (tx, repo) => {
		const created = await repo.insert(statusPage, {
			id: newId("stp"),
			slug: input.slug,
			title: input.title,
			description: input.description,
			published: false,
			hideLatency: input.hideLatency,
			historyDays: input.historyDays,
			groups: withGroupIds(input.groups),
			createdBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "statusPage.create",
				resourceType: "statusPage",
				resourceId: created.id,
				resourceName: created.title,
				metadata: { slug: created.slug },
			},
			tx,
		);
		return created;
	});
	return toDto(row);
}

export async function updateStatusPage(
	ctx: OrgContext,
	input: z.infer<typeof StatusPageUpdateInput>,
) {
	const existing = found(
		await ctx.repo.selectOne(statusPage, eq(statusPage.id, input.id)),
		"Status page",
	);
	if (input.slug !== undefined && input.slug !== existing.slug) {
		await assertSlugFree(ctx, input.slug, existing.id);
	}
	if (input.groups) {
		await assertChecksOwned(
			ctx,
			input.groups.flatMap((g) => g.components.map((c) => c.checkId)),
			true,
		);
	}
	const row = await ctx.withTx(async (tx, repo) => {
		const [updated] = await repo.update(
			statusPage,
			{
				slug: input.slug ?? existing.slug,
				title: input.title ?? existing.title,
				description: input.description === undefined ? existing.description : input.description,
				hideLatency: input.hideLatency ?? existing.hideLatency,
				historyDays: input.historyDays ?? existing.historyDays,
				groups: input.groups ? withGroupIds(input.groups) : existing.groups,
				updatedAt: new Date(),
			},
			eq(statusPage.id, existing.id),
		);
		if (!updated) throw new AppError("NOT_FOUND", "Status page not found");
		await audit.record(
			ctx,
			{
				action: "statusPage.update",
				resourceType: "statusPage",
				resourceId: updated.id,
				resourceName: updated.title,
				metadata: {
					slug: updated.slug,
					published: updated.published,
					changed: Object.keys(input).filter((k) => k !== "id"),
				},
			},
			tx,
		);
		return updated;
	});
	dropStatusCache(existing.slug);
	dropStatusCache(row.slug);
	return toDto(row);
}

export async function setStatusPagePublished(ctx: OrgContext, id: string, published: boolean) {
	const existing = found(
		await ctx.repo.selectOne(statusPage, eq(statusPage.id, id)),
		"Status page",
	);
	if (published && existing.groups.every((g) => g.components.length === 0)) {
		throw new AppError("BAD_REQUEST", "Add at least one component before publishing the page.");
	}
	const row = await ctx.withTx(async (tx, repo) => {
		const [updated] = await repo.update(
			statusPage,
			{ published, updatedAt: new Date() },
			eq(statusPage.id, existing.id),
		);
		if (!updated) throw new AppError("NOT_FOUND", "Status page not found");
		await audit.record(
			ctx,
			{
				action: published ? "statusPage.publish" : "statusPage.unpublish",
				resourceType: "statusPage",
				resourceId: updated.id,
				resourceName: updated.title,
				metadata: { slug: updated.slug },
			},
			tx,
		);
		return updated;
	});
	dropStatusCache(row.slug);
	return toDto(row);
}

export async function deleteStatusPage(ctx: OrgContext, id: string) {
	const existing = found(
		await ctx.repo.selectOne(statusPage, eq(statusPage.id, id)),
		"Status page",
	);
	await ctx.withTx(async (tx, repo) => {
		await repo.remove(statusPage, eq(statusPage.id, existing.id));
		await audit.record(
			ctx,
			{
				action: "statusPage.delete",
				resourceType: "statusPage",
				resourceId: existing.id,
				resourceName: existing.title,
				metadata: { slug: existing.slug, wasPublished: existing.published },
			},
			tx,
		);
	});
	dropStatusCache(existing.slug);
	return { id: existing.id };
}

/** The page as the public would see it, for the editor: works for unpublished and unsaved pages, members only. */
export async function previewStatusPage(
	ctx: OrgContext,
	input: z.infer<typeof StatusPagePreviewInput>,
): Promise<PublicStatusView> {
	return buildStatusView(
		ctx.deps.db,
		"preview",
		{
			organizationId: ctx.org.orgId,
			title: input.title,
			description: input.description,
			hideLatency: input.hideLatency,
			historyDays: input.historyDays,
			groups: withGroupIds(input.groups),
		},
		Date.now(),
	);
}
