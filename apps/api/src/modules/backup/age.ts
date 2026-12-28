import type { Keyring } from "@wcws/crypto";
import { type Database, instanceSecret, instanceSetting, toEnvelope } from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError } from "@wcws/shared";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { iso } from "../../util";

const log = getLogger("backup.key");

const RECIPIENT_KEY = "backup.age_recipient";
const RecipientSchema = z.object({ recipient: z.string().startsWith("age1") });

/** Row key of the identity in `instance_secret`; its envelope AAD is `instance_secret.value:<name>`. */
const identityRowName = (orgId: string): string => `backup.age_identity:${orgId}`;
const identityAad = (name: string): string => `instance_secret.value:${name}`;

export type OrgBackupKey = { recipient: string; createdAt: string };

/** Recipient of an existing key, or null before the first backup. Never creates anything. */
export async function findOrgKey(db: Database, orgId: string): Promise<OrgBackupKey | null> {
	const row = (
		await db
			.select({ value: instanceSetting.value, updatedAt: instanceSetting.updatedAt })
			.from(instanceSetting)
			.where(and(eq(instanceSetting.organizationId, orgId), eq(instanceSetting.key, RECIPIENT_KEY)))
			.limit(1)
	)[0];
	const parsed = RecipientSchema.safeParse(row?.value);
	return row && parsed.success
		? { recipient: parsed.data.recipient, createdAt: iso(row.updatedAt) }
		: null;
}

/**
 * The organization's age key pair, created on first use. The identity (private key) is stored as an
 * envelope bound to the organization and never leaves the control plane except through the audited
 * `backup.key.reveal`; only the recipient (public key) is stored in the clear and sent to nodes.
 * Two first uses racing each other end up with the same pair: the loser waits on the primary key.
 */
export async function ensureOrgKey(
	db: Database,
	keyring: Keyring,
	orgId: string,
): Promise<OrgBackupKey> {
	const existing = await findOrgKey(db, orgId);
	if (existing) return existing;

	const name = identityRowName(orgId);
	await db.transaction(async (tx) => {
		const fresh = await generateIdentity();
		const claimed = await tx
			.insert(instanceSecret)
			.values({ name, value: toEnvelope(keyring.encrypt(fresh, identityAad(name))) })
			.onConflictDoNothing({ target: instanceSecret.name })
			.returning({ name: instanceSecret.name });
		let identity = fresh;
		if (claimed.length === 0) {
			// The identity exists but its recipient row does not (an interrupted earlier attempt).
			const row = (
				await tx
					.select({ value: instanceSecret.value })
					.from(instanceSecret)
					.where(eq(instanceSecret.name, name))
					.limit(1)
			)[0];
			if (!row) throw new AppError("INTERNAL", "The backup key could not be created");
			identity = keyring.decrypt(row.value, identityAad(name));
		}
		await tx
			.insert(instanceSetting)
			.values({
				organizationId: orgId,
				key: RECIPIENT_KEY,
				value: { recipient: await identityToRecipient(identity) },
			})
			.onConflictDoNothing({
				target: [instanceSetting.organizationId, instanceSetting.key],
				where: sql`organization_id is not null`,
			});
	});
	const created = await findOrgKey(db, orgId);
	if (!created) throw new AppError("INTERNAL", "The backup key could not be created");
	return created;
}

/** The private key, for restores and the audited export. Callers must not log or return it elsewhere. */
export async function loadIdentity(db: Database, keyring: Keyring, orgId: string): Promise<string> {
	const name = identityRowName(orgId);
	const row = (
		await db
			.select({ value: instanceSecret.value })
			.from(instanceSecret)
			.where(eq(instanceSecret.name, name))
			.limit(1)
	)[0];
	if (!row) throw new AppError("NOT_FOUND", "This organization has no backup key yet");
	try {
		return keyring.decrypt(row.value, identityAad(name));
	} catch (e) {
		log.error({ err: e, orgId }, "backup identity decryption failed");
		throw new AppError("INTERNAL", "The backup key could not be decrypted");
	}
}
