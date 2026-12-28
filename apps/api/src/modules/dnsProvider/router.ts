import { dnsProvider } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import {
	AppError,
	DnsProviderCreateSchema,
	DnsProviderKindSchema,
	DnsProviderNameSchema,
	newId,
} from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { prepareNodesUsingDnsProvider } from "../node/service";
import { testDnsProvider } from "./providers";
import {
	credentialsForKind,
	dnsProviderUsage,
	openCredentials,
	sealCredentials,
	toDto,
} from "./service";

const log = getLogger("dns-provider");

const Id = z.object({ id: z.string().min(1).max(64) });

export const dnsProviderRouter = router({
	/** Names and kinds, never credentials. Developers and viewers read it to pick a provider for a domain. */
	list: orgProcedure("dnsProvider", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(dnsProvider, {
				where: [keysetBefore(dnsProvider.createdAt, dnsProvider.id, input.cursor)],
				orderBy: [desc(dnsProvider.createdAt), desc(dnsProvider.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			const usage = await dnsProviderUsage(
				ctx.deps.db,
				ctx.org.orgId,
				page.items.map((r) => r.id),
			);
			return {
				items: page.items.map(({ credentials: _credentials, ...r }) =>
					toDto(r, usage.get(r.id) ?? []),
				),
				nextCursor: page.nextCursor,
			};
		}),

	/** The credentials are validated against the kind, then stored as one envelope bound to the row. */
	create: orgProcedure("dnsProvider", "create")
		.meta({ rateLimit: { name: "dnsProvider.create", max: 20, windowSec: 60 } })
		.input(DnsProviderCreateSchema)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const id = newId("dns");
				const { credentials: _credentials, ...row } = await repo.insert(dnsProvider, {
					id,
					name: input.name,
					kind: input.kind,
					credentials: sealCredentials(ctx.deps.keyring, id, input),
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "dnsProvider.create",
						resourceType: "dnsProvider",
						resourceId: id,
						resourceName: row.name,
						metadata: { kind: row.kind },
					},
					tx,
				);
				return toDto(row, []);
			}),
		),

	/**
	 * Rename, and/or replace the credentials. The kind never changes: a credential is bound to the provider it was
	 * created for. Nodes that serve a domain through this provider receive the new credentials right away.
	 */
	update: orgProcedure("dnsProvider", "update")
		.meta({ rateLimit: { name: "dnsProvider.update", max: 30, windowSec: 60 } })
		.input(
			Id.extend({
				name: DnsProviderNameSchema.optional(),
				credentials: z.record(z.string(), z.unknown()).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const result = await ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(dnsProvider, eq(dnsProvider.id, input.id)),
					"DNS provider",
				);
				const kind = DnsProviderKindSchema.parse(existing.kind);
				const auth =
					input.credentials === undefined ? undefined : credentialsForKind(kind, input.credentials);
				const [updated] = await repo.update(
					dnsProvider,
					{
						...(input.name === undefined ? {} : { name: input.name }),
						...(auth === undefined
							? {}
							: {
									credentials: sealCredentials(ctx.deps.keyring, existing.id, auth),
									// The old test result says nothing about the new credentials.
									lastTestAt: null,
									lastTestOk: null,
									lastTestMessage: null,
								}),
						updatedAt: new Date(),
					},
					eq(dnsProvider.id, existing.id),
				);
				const { credentials: _stored, ...row } = found(updated, "DNS provider");
				await audit.record(
					ctx,
					{
						action: "dnsProvider.update",
						resourceType: "dnsProvider",
						resourceId: existing.id,
						resourceName: row.name,
						metadata: {
							kind,
							changed: [
								...(input.name === undefined ? [] : ["name"]),
								...(auth === undefined ? [] : ["credentials"]),
							],
						},
					},
					tx,
				);
				const usage = await dnsProviderUsage(tx, ctx.org.orgId, [existing.id]);
				return { dto: toDto(row, usage.get(existing.id) ?? []), rotated: auth !== undefined };
			});
			if (result.rotated) {
				prepareNodesUsingDnsProvider(ctx.deps, ctx.org.orgId, input.id).catch((err: unknown) =>
					log.warn(
						{ err, dnsProviderId: input.id },
						"could not push rotated DNS credentials to nodes",
					),
				);
			}
			return result.dto;
		}),

	/** Refused while a service serves a domain through the provider, so a redeploy cannot silently lose its certificate. */
	delete: orgProcedure("dnsProvider", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(dnsProvider, eq(dnsProvider.id, input.id)),
					"DNS provider",
				);
				const users =
					(await dnsProviderUsage(tx, ctx.org.orgId, [existing.id])).get(existing.id) ?? [];
				if (users.length > 0) {
					throw new AppError(
						"CONFLICT",
						`DNS provider is used by: ${users
							.slice(0, 5)
							.map((u) => u.name)
							.join(", ")}`,
					);
				}
				await repo.remove(dnsProvider, eq(dnsProvider.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "dnsProvider.delete",
						resourceType: "dnsProvider",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { kind: existing.kind },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	/**
	 * Ask the provider's own API whether the credentials work and which zones they can see. The call goes through the
	 * SSRF-guarded client and only ever to the provider's host. The outcome is kept on the row.
	 */
	test: orgProcedure("dnsProvider", "test")
		.meta({ rateLimit: { name: "dnsProvider.test", max: 20, windowSec: 60 } })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const row = found(
				await ctx.repo.selectOne(dnsProvider, eq(dnsProvider.id, input.id)),
				"DNS provider",
			);
			const result = await testDnsProvider(openCredentials(ctx.deps.keyring, row));
			await ctx.withTx(async (tx, repo) => {
				await repo.update(
					dnsProvider,
					{ lastTestAt: new Date(), lastTestOk: result.ok, lastTestMessage: result.message },
					eq(dnsProvider.id, row.id),
				);
				await audit.record(
					ctx,
					{
						action: "dnsProvider.test",
						resourceType: "dnsProvider",
						resourceId: row.id,
						resourceName: row.name,
						metadata: { kind: row.kind, ok: result.ok },
					},
					tx,
				);
			});
			return result;
		}),
});
