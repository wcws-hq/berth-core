import { randomToken, safeEqual, sha256Hex } from "@wcws/crypto";
import { newId } from "@wcws/shared";
import { and, asc, eq, isNull, like } from "drizzle-orm";
import type { DbOrTx } from "./client";
import { account, member, passwordReset, session, twoFactor, user, verification } from "./schema";

/** The organization a recovery audit entry is filed under: the person's oldest membership, or none. */
export async function firstOrganizationId(db: DbOrTx, userId: string): Promise<string | null> {
	const row = (
		await db
			.select({ organizationId: member.organizationId })
			.from(member)
			.where(eq(member.userId, userId))
			.orderBy(asc(member.createdAt), asc(member.id))
			.limit(1)
	)[0];
	return row?.organizationId ?? null;
}

/** A reset link lives for 30 minutes, whoever issued it. */
export const PASSWORD_RESET_TTL_MS = 30 * 60_000;

export type PasswordResetVia = "admin" | "cli";

export type IssuedPasswordReset = { id: string; token: string; expiresAt: Date };

/** The page that redeems a token. The token sits in the fragment so it reaches no server log and no Referer header. */
export function passwordResetUrl(baseUrl: string, token: string): string {
	return `${baseUrl.replace(/\/$/, "")}/reset-password#token=${token}`;
}

/** Tokens are `<id>.<secret>`: the id finds the row, only the secret is hashed and compared. */
export function parsePasswordResetToken(token: string): { id: string; secret: string } | null {
	const dot = token.indexOf(".");
	if (dot <= 0 || dot === token.length - 1) return null;
	const id = token.slice(0, dot);
	const secret = token.slice(dot + 1);
	return id.startsWith("prs_") ? { id, secret } : null;
}

const DUMMY_HASH = sha256Hex("wcws.password_reset.dummy");

/** Constant-time check of a presented secret against the stored hash; compares a dummy when there is no row. */
export function passwordResetSecretMatches(
	row: { tokenHash: string } | undefined,
	secret: string,
): boolean {
	const ok = safeEqual(sha256Hex(secret), row?.tokenHash ?? DUMMY_HASH);
	return ok && row !== undefined;
}

/** Whether the person has a password to reset (single sign-on only accounts do not). */
export async function hasPasswordAccount(db: DbOrTx, userId: string): Promise<boolean> {
	const rows = await db
		.select({ id: account.id })
		.from(account)
		.where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
		.limit(1);
	return rows.length > 0;
}

/**
 * Create a reset token for `userId` and invalidate every earlier unused one. The secret is returned
 * once and never stored. Call inside the transaction that audits the issue.
 */
export async function issuePasswordReset(
	tx: DbOrTx,
	input: { userId: string; via: PasswordResetVia; issuedBy: string | null; now?: Date },
): Promise<IssuedPasswordReset> {
	const now = input.now ?? new Date();
	await tx
		.update(passwordReset)
		.set({ invalidatedAt: now })
		.where(
			and(
				eq(passwordReset.userId, input.userId),
				isNull(passwordReset.usedAt),
				isNull(passwordReset.invalidatedAt),
			),
		);
	const id = newId("prs");
	const secret = randomToken(32);
	const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TTL_MS);
	await tx.insert(passwordReset).values({
		id,
		userId: input.userId,
		tokenHash: sha256Hex(secret),
		expiresAt,
		issuedVia: input.via,
		issuedBy: input.issuedBy,
		createdAt: now,
	});
	return { id, token: `${id}.${secret}`, expiresAt };
}

/** Sessions end, and so does every "trust this device" record that lets a sign-in skip the second factor. */
export async function endSessionsAndTrustedDevices(tx: DbOrTx, userId: string): Promise<number> {
	const ended = await tx
		.delete(session)
		.where(eq(session.userId, userId))
		.returning({ id: session.id });
	await dropTrustedDevices(tx, userId);
	return ended.length;
}

async function dropTrustedDevices(tx: DbOrTx, userId: string): Promise<void> {
	await tx
		.delete(verification)
		.where(and(like(verification.identifier, "trust-device-%"), eq(verification.value, userId)));
}

/** Turn two-factor off for one account: its secret and recovery codes go, passkeys and password stay. */
export async function disableTwoFactor(tx: DbOrTx, userId: string): Promise<boolean> {
	const removed = await tx
		.delete(twoFactor)
		.where(eq(twoFactor.userId, userId))
		.returning({ id: twoFactor.id });
	const flipped = await tx
		.update(user)
		.set({ twoFactorEnabled: false, updatedAt: new Date() })
		.where(and(eq(user.id, userId), eq(user.twoFactorEnabled, true)))
		.returning({ id: user.id });
	await dropTrustedDevices(tx, userId);
	return removed.length > 0 || flipped.length > 0;
}
