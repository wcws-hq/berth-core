import type { Keyring } from "@wcws/crypto";
import { certificate, type Database, type DbOrTx } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, type DeliveredCertificate } from "@wcws/shared";
import { and, eq, inArray, sql } from "drizzle-orm";
import { iso } from "../../util";
import { certificateStatus } from "./parse";

const log = getLogger("certificate");

type CertificateRow = typeof certificate.$inferSelect;

export const chainAad = (id: string): string => `certificate.chain:${id}`;
export const privateKeyAad = (id: string): string => `certificate.private_key:${id}`;

export type UsedBy = { id: string; name: string };

/**
 * Metadata only. There is deliberately no field that could carry the chain or the key: those leave the
 * control plane through `certificate.revealKey` (audited) and in the signed deploy command, nowhere else.
 */
export function toDto(
	row: Omit<CertificateRow, "chain" | "privateKey">,
	usedBy: UsedBy[],
	now: Date,
) {
	const { status, daysLeft } = certificateStatus(row.notAfter, now);
	return {
		id: row.id,
		name: row.name,
		commonName: row.commonName,
		subjects: row.subjects,
		issuer: row.issuer,
		serialNumber: row.serialNumber,
		fingerprint: row.fingerprint,
		keyType: row.keyType as "rsa" | "ec",
		keyBits: row.keyBits,
		chainLength: row.chainLength,
		notBefore: iso(row.notBefore),
		notAfter: iso(row.notAfter),
		status,
		daysLeft,
		usedBy,
		createdAt: iso(row.createdAt),
	};
}

/** Services of the organization that serve a domain with one of `certificateIds` (all certificates when omitted). */
export async function certificateUsage(
	db: DbOrTx,
	organizationId: string,
	certificateIds?: readonly string[],
): Promise<Map<string, UsedBy[]>> {
	if (certificateIds?.length === 0) return new Map();
	const rows = await db.execute<{ certificate_id: string; id: string; name: string }>(sql`
		select d.value ->> 'certificateId' as certificate_id, s.id, s.name
		from service s, jsonb_array_elements(coalesce(s.spec -> 'domains', '[]'::jsonb)) as d(value)
		where s.organization_id = ${organizationId}
			and d.value ? 'certificateId'
			${
				certificateIds
					? sql`and d.value ->> 'certificateId' in (${sql.join(
							certificateIds.map((id) => sql`${id}`),
							sql`, `,
						)})`
					: sql``
			}
		group by 1, s.id, s.name
		order by s.name
	`);
	const out = new Map<string, UsedBy[]>();
	for (const r of rows)
		out.set(r.certificate_id, [...(out.get(r.certificate_id) ?? []), { id: r.id, name: r.name }]);
	return out;
}

/** The decrypted certificates a deployment delivers to its node. Org scoped; a missing id is an error, never skipped. */
export async function loadDeliverableCertificates(
	db: Database,
	keyring: Keyring,
	organizationId: string,
	ids: readonly string[],
	now: Date,
): Promise<DeliveredCertificate[]> {
	const unique = [...new Set(ids)];
	if (unique.length === 0) return [];
	const rows = await db
		.select()
		.from(certificate)
		.where(and(eq(certificate.organizationId, organizationId), inArray(certificate.id, unique)));
	const byId = new Map(rows.map((r) => [r.id, r]));
	return unique.map((id) => {
		const row = byId.get(id);
		if (!row)
			throw new AppError(
				"POLICY_VIOLATION",
				"A certificate used by this service does not exist anymore.",
			);
		if (row.notAfter.getTime() <= now.getTime()) {
			throw new AppError(
				"POLICY_VIOLATION",
				`Certificate ${row.name} expired on ${iso(row.notAfter)}. Upload a renewed one and select it.`,
			);
		}
		try {
			return {
				id: row.id,
				certificatePem: keyring.decrypt(row.chain, chainAad(row.id)),
				privateKeyPem: keyring.decrypt(row.privateKey, privateKeyAad(row.id)),
			};
		} catch (err) {
			log.error({ err, certificateId: row.id }, "certificate decryption failed");
			throw new AppError("INTERNAL", `Certificate ${row.name} could not be decrypted.`);
		}
	});
}
