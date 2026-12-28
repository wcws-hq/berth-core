import { registry, toEnvelope } from "@wcws/db";
import { AppError, newId } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { getOrgPolicy } from "../settings/service";
import {
	RegistryHost,
	registryPasswordAad,
	servicesUsingRegistry,
	testRegistryCredentials,
	toDto,
} from "./service";

const Id = z.object({ id: z.string().min(1).max(64) });
const Name = z.string().trim().min(1).max(64);
const Username = z.string().min(1).max(256);
const Password = z.string().min(1).max(4096);

const TestInput = z.union([
	Id,
	z.object({ host: RegistryHost, username: Username, password: Password }),
]);

export const registryRouter = router({
	list: orgProcedure("registry", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(registry, {
				where: [keysetBefore(registry.createdAt, registry.id, input.cursor)],
				orderBy: [desc(registry.createdAt), desc(registry.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			return { items: page.items.map(toDto), nextCursor: page.nextCursor };
		}),

	create: orgProcedure("registry", "create")
		.input(z.object({ name: Name, host: RegistryHost, username: Username, password: Password }))
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const id = newId("reg");
				const row = await repo.insert(registry, {
					id,
					name: input.name,
					host: input.host,
					username: input.username,
					password: toEnvelope(ctx.deps.keyring.encrypt(input.password, registryPasswordAad(id))),
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "registry.create",
						resourceType: "registry",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { host: row.host, username: row.username },
					},
					tx,
				);
				return toDto(row);
			}),
		),

	/** Omitted fields stay as they are; the password is only replaced when a new one is sent. */
	update: orgProcedure("registry", "update")
		.input(
			Id.extend({
				name: Name.optional(),
				host: RegistryHost.optional(),
				username: Username.optional(),
				password: Password.optional(),
			}),
		)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(registry, eq(registry.id, input.id)),
					"Registry",
				);
				if (
					input.host !== undefined &&
					input.host !== existing.host &&
					input.password === undefined
				) {
					throw new AppError(
						"BAD_REQUEST",
						"Changing the registry host requires entering the password again.",
					);
				}
				const [row] = await repo.update(
					registry,
					{
						...(input.name === undefined ? {} : { name: input.name }),
						...(input.host === undefined ? {} : { host: input.host }),
						...(input.username === undefined ? {} : { username: input.username }),
						...(input.password === undefined
							? {}
							: {
									password: toEnvelope(
										ctx.deps.keyring.encrypt(input.password, registryPasswordAad(existing.id)),
									),
								}),
						updatedAt: new Date(),
					},
					eq(registry.id, existing.id),
				);
				const updated = found(row, "Registry");
				await audit.record(
					ctx,
					{
						action: "registry.update",
						resourceType: "registry",
						resourceId: updated.id,
						resourceName: updated.name,
						metadata: {
							changed: (["name", "host", "username", "password"] as const).filter(
								(k) => input[k] !== undefined,
							),
						},
					},
					tx,
				);
				return toDto(updated);
			}),
		),

	/** Refused while a service spec still pulls from the registry, so a redeploy cannot silently break. */
	delete: orgProcedure("registry", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(registry, eq(registry.id, input.id)),
					"Registry",
				);
				const users = await servicesUsingRegistry(tx, ctx.org.orgId, existing.id);
				if (users.length > 0) {
					throw new AppError("CONFLICT", `Registry is used by: ${users.join(", ")}`);
				}
				await repo.remove(registry, eq(registry.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "registry.delete",
						resourceType: "registry",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { host: existing.host },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	/** Checks the credentials against the registry API. Pass an id to test a stored registry or raw values before saving. */
	test: orgProcedure("registry", "update")
		.meta({ rateLimit: { name: "registry.test", max: 20, windowSec: 60 } })
		.input(TestInput)
		.mutation(async ({ ctx, input }) => {
			const policy = await getOrgPolicy(ctx.deps.db, ctx.org.orgId);
			let creds: { host: string; username: string; password: string };
			if ("id" in input) {
				const row = found(
					await ctx.repo.selectOne(registry, eq(registry.id, input.id)),
					"Registry",
				);
				creds = {
					host: row.host,
					username: row.username,
					password: ctx.deps.keyring.decrypt(row.password, registryPasswordAad(row.id)),
				};
			} else creds = input;
			return testRegistryCredentials(creds, { allowLocal: policy.allowLocalRegistries });
		}),
});
