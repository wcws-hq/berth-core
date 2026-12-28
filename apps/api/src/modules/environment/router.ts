import { environment, project, service } from "@wcws/db";
import { AppError, newId, slug } from "@wcws/shared";
import { count, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso, slugFromName } from "../../util";
import { getOrgPolicy } from "../settings/service";

const PodSecurity = z.enum(["restricted", "baseline"]);

export const toDto = (r: typeof environment.$inferSelect) => ({
	id: r.id,
	projectId: r.projectId,
	name: r.name,
	slug: r.slug,
	podSecurity: r.podSecurity as z.infer<typeof PodSecurity>,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

const Id = z.object({ id: z.string().min(1).max(64) });

export async function assertPodSecurityAllowed(
	ctx: { deps: { db: Parameters<typeof getOrgPolicy>[0] }; org: { orgId: string } },
	level: z.infer<typeof PodSecurity>,
): Promise<void> {
	if (
		level === "baseline" &&
		!(await getOrgPolicy(ctx.deps.db, ctx.org.orgId)).allowBaselineProfile
	) {
		throw new AppError(
			"POLICY_VIOLATION",
			"The baseline pod security profile is disabled by policy",
		);
	}
}

export const environmentRouter = router({
	list: orgProcedure("environment", "read")
		.input(PageInput.extend({ projectId: z.string().min(1).max(64).optional() }))
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(environment, {
				where: [
					input.projectId ? eq(environment.projectId, input.projectId) : undefined,
					keysetBefore(environment.createdAt, environment.id, input.cursor),
				],
				orderBy: [desc(environment.createdAt), desc(environment.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			return { items: page.items.map(toDto), nextCursor: page.nextCursor };
		}),

	get: orgProcedure("environment", "read")
		.input(Id)
		.query(async ({ ctx, input }) =>
			toDto(
				found(await ctx.repo.selectOne(environment, eq(environment.id, input.id)), "Environment"),
			),
		),

	create: orgProcedure("environment", "create")
		.input(
			z.object({
				projectId: z.string().min(1).max(64),
				name: z.string().trim().min(1).max(80),
				slug: slug.optional(),
				podSecurity: PodSecurity.default("restricted"),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				found(await repo.selectOne(project, eq(project.id, input.projectId)), "Project");
				await assertPodSecurityAllowed(ctx, input.podSecurity);
				const row = await repo.insert(environment, {
					id: newId("env"),
					projectId: input.projectId,
					name: input.name,
					slug: input.slug ?? (slugFromName(input.name) || "env"),
					podSecurity: input.podSecurity,
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "environment.create",
						resourceType: "environment",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { projectId: row.projectId },
					},
					tx,
				);
				return toDto(row);
			}),
		),

	update: orgProcedure("environment", "update")
		.input(
			Id.extend({
				name: z.string().trim().min(1).max(80).optional(),
				podSecurity: PodSecurity.optional(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				if (input.podSecurity) await assertPodSecurityAllowed(ctx, input.podSecurity);
				const [row] = await repo.update(
					environment,
					{
						...(input.name !== undefined ? { name: input.name } : {}),
						...(input.podSecurity !== undefined ? { podSecurity: input.podSecurity } : {}),
						updatedAt: new Date(),
					},
					eq(environment.id, input.id),
				);
				const updated = found(row, "Environment");
				await audit.record(
					ctx,
					{
						action: "environment.update",
						resourceType: "environment",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: { changed: Object.keys(input).filter((k) => k !== "id") },
					},
					tx,
				);
				return toDto(updated);
			}),
		),

	delete: orgProcedure("environment", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(environment, eq(environment.id, input.id)),
					"Environment",
				);
				const services = (
					await tx
						.select({ n: count() })
						.from(service)
						.where(repo.where(service, eq(service.environmentId, existing.id)))
				)[0]?.n;
				if (services)
					throw new AppError("CONFLICT", `Delete the environment's ${services} service(s) first`);
				await repo.remove(environment, eq(environment.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "environment.delete",
						resourceType: "environment",
						resourceId: existing.id,
						resourceName: existing.name,
					},
					tx,
				);
				return { ok: true as const };
			}),
		),
});
