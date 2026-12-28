import { certificate, toEnvelope } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, CertificatePemSchema, newId, PrivateKeyPemSchema } from "@wcws/shared";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { encodeCursor, keysetBefore, PageInput, toPage } from "../../pagination";
import { audit, orgProcedure, router } from "../../trpc";
import { found } from "../../util";
import { parseCertificateBundle } from "./parse";
import { certificateUsage, chainAad, privateKeyAad, toDto } from "./service";

const log = getLogger("certificate");

const Id = z.object({ id: z.string().min(1).max(64) });
const Name = z.string().trim().min(1).max(64);

export const certificateRouter = router({
	list: orgProcedure("certificate", "read")
		.input(PageInput)
		.query(async ({ ctx, input }) => {
			const rows = await ctx.repo.query(certificate, {
				where: [keysetBefore(certificate.createdAt, certificate.id, input.cursor)],
				orderBy: [desc(certificate.createdAt), desc(certificate.id)],
				limit: input.limit + 1,
			});
			const page = toPage(rows, input.limit, (r) => encodeCursor(r.createdAt, r.id));
			const usage = await certificateUsage(
				ctx.deps.db,
				ctx.org.orgId,
				page.items.map((r) => r.id),
			);
			const now = new Date();
			return {
				items: page.items.map((r) => toDto(r, usage.get(r.id) ?? [], now)),
				nextCursor: page.nextCursor,
			};
		}),

	/** Validates the pair (parses, checks strength, expiry and that the key belongs to the leaf) and stores it encrypted. */
	create: orgProcedure("certificate", "create")
		.meta({ rateLimit: { name: "certificate.create", max: 20, windowSec: 60 } })
		.input(
			z.object({
				name: Name,
				certificatePem: z.string().trim().pipe(CertificatePemSchema),
				privateKeyPem: z.string().trim().pipe(PrivateKeyPemSchema),
			}),
		)
		.mutation(({ ctx, input }) => {
			const parsed = parseCertificateBundle(input.certificatePem, input.privateKeyPem, new Date());
			return ctx.withTx(async (tx, repo) => {
				const id = newId("crt");
				const row = await repo.insert(certificate, {
					id,
					name: input.name,
					chain: toEnvelope(ctx.deps.keyring.encrypt(parsed.chainPem, chainAad(id))),
					privateKey: toEnvelope(ctx.deps.keyring.encrypt(input.privateKeyPem, privateKeyAad(id))),
					commonName: parsed.commonName,
					subjects: parsed.subjects,
					issuer: parsed.issuer,
					serialNumber: parsed.serialNumber,
					fingerprint: parsed.fingerprint,
					keyType: parsed.keyType,
					keyBits: parsed.keyBits,
					chainLength: parsed.chainLength,
					notBefore: parsed.notBefore,
					notAfter: parsed.notAfter,
					createdBy: ctx.user.id,
				});
				await audit.record(
					ctx,
					{
						action: "certificate.create",
						resourceType: "certificate",
						resourceId: id,
						resourceName: row.name,
						metadata: {
							commonName: row.commonName,
							fingerprint: row.fingerprint,
							notAfter: row.notAfter.toISOString(),
						},
					},
					tx,
				);
				return toDto(row, [], new Date());
			});
		}),

	/** Refused while a service still serves a domain with the certificate, so a redeploy cannot silently break. */
	delete: orgProcedure("certificate", "delete")
		.input(Id)
		.mutation(({ ctx, input }) =>
			ctx.withTx(async (tx, repo) => {
				const existing = found(
					await repo.selectOne(certificate, eq(certificate.id, input.id)),
					"Certificate",
				);
				const users =
					(await certificateUsage(tx, ctx.org.orgId, [existing.id])).get(existing.id) ?? [];
				if (users.length > 0) {
					throw new AppError(
						"CONFLICT",
						`Certificate is used by: ${users
							.slice(0, 5)
							.map((u) => u.name)
							.join(", ")}`,
					);
				}
				await repo.remove(certificate, eq(certificate.id, existing.id));
				await audit.record(
					ctx,
					{
						action: "certificate.delete",
						resourceType: "certificate",
						resourceId: existing.id,
						resourceName: existing.name,
						metadata: { fingerprint: existing.fingerprint },
					},
					tx,
				);
				return { ok: true as const };
			}),
		),

	/** The only code path that returns a private key. The audit entry is written before decryption. */
	revealKey: orgProcedure("certificate", "reveal")
		.meta({ rateLimit: { name: "certificate.reveal", max: 30, windowSec: 60 } })
		.input(Id)
		.mutation(async ({ ctx, input }) => {
			const row = found(
				await ctx.repo.selectOne(certificate, eq(certificate.id, input.id)),
				"Certificate",
			);
			await audit.record(ctx, {
				action: "certificate.reveal_key",
				resourceType: "certificate",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { fingerprint: row.fingerprint },
			});
			try {
				return {
					id: row.id,
					name: row.name,
					privateKeyPem: ctx.deps.keyring.decrypt(row.privateKey, privateKeyAad(row.id)),
				};
			} catch (e) {
				log.error({ err: e, certificateId: row.id }, "certificate key decryption failed");
				throw new AppError("INTERNAL", "The private key could not be decrypted");
			}
		}),
});
