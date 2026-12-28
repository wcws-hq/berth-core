import { environment, secret, service, toEnvelope } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, newId } from "@wcws/shared";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found, iso } from "../../util";

const log = getLogger("secret");

/** Binds a ciphertext to its row and column; a copied envelope fails to decrypt anywhere else. */
const secretAad = (id: string): string => `secret.value:${id}`;

const Name = z
	.string()
	.regex(/^[A-Za-z0-9_.-]{1,128}$/, "letters, digits, dot, dash and underscore (max 128)");
const Value = z.string().min(1).max(65_536);
const Id = z.object({ id: z.string().min(1).max(64) });

/** Metadata only. There is deliberately no field that could carry a value. */
const toDto = (r: Omit<typeof secret.$inferSelect, "value">) => ({
	id: r.id,
	environmentId: r.environmentId,
	name: r.name,
	createdAt: iso(r.createdAt),
	updatedAt: iso(r.updatedAt),
});

export const secretRouter = router({
	list: orgProcedure("secret", "read")
		.input(PageInput.extend({ environmentId: z.string().min(1).max(64) }))
		.query(async ({ ctx, input }) => {
			const rows = await ctx.deps.db
				.select({
					id: secret.id,
					organizationId: secret.organizationId,
					environmentId: secret.environmentId,
					name: secret.name,
					createdBy: secret.createdBy,
					createdAt: secret.createdAt,
					updatedAt: secret.updatedAt,
				})
				.from(secret)
				.where(
					ctx.repo.where(
						secret,
						eq(secret.environmentId, input.environmentId),
						keysetBefore(secret.createdAt, secret.id, input.cursor),
					),
				)
				.orderBy(desc(secret.createdAt), desc(secret.id))
				.limit(input.limit + 1);
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			return { items: page.items.map(toDto), nextCursor: page.nextCursor };
		}),

	create: orgProcedure("secret", "create")
		.input(z.object({ environmentId: z.string().min(1).max(64), name: Name, value: Value }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				found(
					await repo.selectOne(environment, eq(environment.id, input.environmentId)),
					"Environment",
				);
				const id = newId("sec");
				const row = await repo.insert(secret, {
					id,
					environmentId: input.environmentId,
					name: input.name,
					value: toEnvelope(ctx.deps.keyring.encrypt(input.value, secretAad(id))),
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "secret.create",
						resourceType: "secret",
						resourceId: id,
						resourceName: row.name,
						metadata: { environmentId: row.environmentId },
					},
					tx,
				);
				return toDto(row);
			}),
		),

	update: orgProcedure("secret", "update")
		.input(Id.extend({ value: Value }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const [row] = await repo.update(
					secret,
					{
						value: toEnvelope(ctx.deps.keyring.encrypt(input.value, secretAad(input.id))),
						updatedAt: new Date(),
					},
					eq(secret.id, input.id),
				);
				const updated = found(row, "Secret");
				await audit.record(
					ctx,
					{
						action: "secret.update",
						resourceType: "secret",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: { environmentId: updated.environmentId },
					},
					tx,
				);
				return toDto(updated);
			}),
		),

	/** Refused while a service spec still references the secret, so a redeploy cannot silently break. */
	delete: orgProcedure("secret", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(await repo.selectOne(secret, eq(secret.id, input.id)), "Secret");
				const users = await tx
					.select({ name: service.name })
					.from(service)
					.where(
						and(
							eq(service.organizationId, ctx.org.orgId),
							eq(service.environmentId, existing.environmentId),
							or(
								sql`${service.spec} -> 'secretEnv' @> ${JSON.stringify([{ secretName: existing.name }])}::jsonb`,
								sql`${service.spec} -> 'basicAuth' -> 'users' @> ${JSON.stringify([{ secretName: existing.name }])}::jsonb`,
								sql`jsonb_path_exists(${service.spec}, '$.configMounts[*].files[*] ? (@.secretName == $name)', ${JSON.stringify({ name: existing.name })}::jsonb)`,
							),
						),
					)
					.limit(5);
				if (users.length > 0) {
					throw new AppError(
						"CONFLICT",
						`Secret is used by: ${users.map((u) => u.name).join(", ")}`,
					);
				}
				await repo.remove(secret, eq(secret.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "secret.delete",
						resourceType: "secret",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { environmentId: existing.environmentId },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	/** The only code path that returns a secret value. The audit entry is written before decryption. */
	reveal: orgProcedure("secret", "reveal")
		.meta({ rateLimit: { name: "secret.reveal", max: 30, windowSec: 60 } })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(secret, eq(secret.id, input.id)), "Secret");
			await audit.record(ctx, {
				action: "secret.reveal",
				resourceType: "secret",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { environmentId: row.environmentId },
			});
			try {
				return {
					id: row.id,
					name: row.name,
					value: ctx.deps.keyring.decrypt(row.value, secretAad(row.id)),
				};
			} catch (e) {
				log.error({ err: e, secretId: row.id }, "secret decryption failed");
				throw new AppError("INTERNAL", "The secret could not be decrypted");
			}
		}),
});
