import { customRole, member } from "@wcws/db";
import {
	ALL_PERMISSIONS,
	AppError,
	BUILTIN_ROLE_PERMISSIONS,
	BUILTIN_ROLES,
	isPermission,
	newId,
	type Permission,
} from "@wcws/shared";
import { and, count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";

const RoleName = z
	.string()
	.trim()
	.min(2)
	.max(40)
	.regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/, "letters, digits, spaces, dot, dash and underscore");

const PermissionList = z
	.array(z.string())
	.max(ALL_PERMISSIONS.length)
	.transform((list, ctx) => {
		const unknown = list.filter((p) => !isPermission(p));
		if (unknown.length > 0) {
			ctx.addIssue({ code: "custom", message: `unknown permissions: ${unknown.join(", ")}` });
			return z.NEVER;
		}
		return [...new Set(list)] as Permission[];
	});

const toDto = (r: typeof customRole.$inferSelect) => ({
	id: r.id,
	name: r.name,
	description: r.description,
	permissions: r.permissions,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

function assertNotEscalating(held: ReadonlySet<Permission>, wanted: readonly Permission[]): void {
	if (wanted.some((p) => !held.has(p))) {
		throw new AppError("FORBIDDEN", "You cannot grant permissions you do not hold");
	}
}

function assertNameFree(name: string): void {
	if ((BUILTIN_ROLES as readonly string[]).includes(name.toLowerCase())) {
		throw new AppError("CONFLICT", "That name is reserved for a built-in role");
	}
}

export const roleRouter = router({
	/** Built-in roles (fixed) followed by one page of custom roles. */
	list: orgProcedure("role", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(customRole, {
				where: [keysetBefore(customRole.createdAt, customRole.id, input.cursor)],
				orderBy: [desc(customRole.createdAt), desc(customRole.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			return {
				builtin: BUILTIN_ROLES.map((name) => ({
					name,
					permissions: [...BUILTIN_ROLE_PERMISSIONS[name]],
				})),
				items: page.items.map(toDto),
				nextCursor: page.nextCursor,
			};
		}),

	get: orgProcedure("role", "read")
		.input(z.object({ id: z.string().min(1).max(64) }))
		.query(async ({ ctx, input }) =>
			toDto(found(await ctx.repo.selectOne(customRole, eq(customRole.id, input.id)), "Role")),
		),

	create: orgProcedure("role", "create")
		.input(
			z.object({
				name: RoleName,
				description: z.string().max(280).default(""),
				permissions: PermissionList,
			}),
		)
		.mutation(({ ctx, input }) => {
			assertNameFree(input.name);
			assertNotEscalating(ctx.perms, input.permissions);
			return ctx.withTx(async (tx, repo) => {
				const row = await repo.insert(customRole, {
					id: newId("rol"),
					name: input.name,
					description: input.description,
					permissions: input.permissions,
				});
				await audit.record(
					ctx,
					{
						action: "role.create",
						resourceType: "role",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { permissions: row.permissions },
					},
					tx,
				);
				return toDto(row);
			});
		}),

	update: orgProcedure("role", "update")
		.input(
			z.object({
				id: z.string().min(1).max(64),
				name: RoleName.optional(),
				description: z.string().max(280).optional(),
				permissions: PermissionList.optional(),
			}),
		)
		.mutation(({ ctx, input }) => {
			if (input.name) assertNameFree(input.name);
			if (input.permissions) assertNotEscalating(ctx.perms, input.permissions);
			return ctx.withTx(async (tx, repo) => {
				const [row] = await repo.update(
					customRole,
					{
						...(input.name !== undefined ? { name: input.name } : {}),
						...(input.description !== undefined ? { description: input.description } : {}),
						...(input.permissions !== undefined ? { permissions: input.permissions } : {}),
						updatedAt: new Date(),
					},
					eq(customRole.id, input.id),
				);
				const updated = found(row, "Role");
				await audit.record(
					ctx,
					{
						action: "role.update",
						resourceType: "role",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: { changed: Object.keys(input).filter((k) => k !== "id") },
					},
					tx,
				);
				return toDto(updated);
			});
		}),

	delete: orgProcedure("role", "delete")
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const role = found(await repo.selectOne(customRole, eq(customRole.id, input.id)), "Role");
				const assigned = (
					await tx
						.select({ n: count() })
						.from(member)
						.where(and(eq(member.organizationId, ctx.org.orgId), eq(member.role, role.id)))
				)[0]?.n;
				if (assigned) throw new AppError("CONFLICT", `${assigned} member(s) still have this role`);
				await repo.remove(customRole, eq(customRole.id, role.id));
				await audit.record(
					ctx,
					{
						action: "role.delete",
						resourceType: "role",
						resourceId: role.id,
						resourceName: role.name,
					},
					tx,
				);
				return { ok: true as const };
			}),
		),
});
