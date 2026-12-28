import { randomToken, safeEqual, sha256Hex } from "@wcws/crypto";
import { type Database, serviceDeployHook, type Tx } from "@wcws/db";
import { and, eq } from "drizzle-orm";

/** Bytes of randomness in a deploy hook token (256 bits). */
const TOKEN_BYTES = 32;
/** Shape of a token as `randomToken` makes it; anything else cannot match, so it is refused before the database. */
export const HOOK_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
/** Compared against when no hook matches, so a miss costs the same as a wrong token. */
const DECOY_HASH = sha256Hex("berth-deploy-hook-decoy");

/** The URL a tool calls to deploy. The token is part of the path, so it is shown once and never stored in clear. */
export const deployHookUrl = (baseUrl: string, serviceId: string, token: string): string =>
	`${baseUrl}/hooks/deploy/${serviceId}/${token}`;

/**
 * Create the hook of a service, or replace its token (the old URL stops working at once). Returns the new token,
 * the only time it exists in clear text.
 */
export async function setDeployHook(
	tx: Tx,
	input: { organizationId: string; serviceId: string; createdBy: string },
): Promise<{ token: string; createdAt: Date }> {
	const token = randomToken(TOKEN_BYTES);
	const createdAt = new Date();
	await tx
		.insert(serviceDeployHook)
		.values({
			serviceId: input.serviceId,
			organizationId: input.organizationId,
			tokenHash: sha256Hex(token),
			createdBy: input.createdBy,
			createdAt,
		})
		.onConflictDoUpdate({
			target: serviceDeployHook.serviceId,
			set: { tokenHash: sha256Hex(token), createdBy: input.createdBy, createdAt },
		});
	return { token, createdAt };
}

/** Delete the hook. False when the service had none. */
export async function removeDeployHook(
	tx: Tx,
	organizationId: string,
	serviceId: string,
): Promise<boolean> {
	const removed = await tx
		.delete(serviceDeployHook)
		.where(
			and(
				eq(serviceDeployHook.serviceId, serviceId),
				eq(serviceDeployHook.organizationId, organizationId),
			),
		)
		.returning({ serviceId: serviceDeployHook.serviceId });
	return removed.length > 0;
}

/** Whether the service has a hook and since when. Never the token, which is not stored. */
export async function deployHookState(
	db: Database,
	organizationId: string,
	serviceId: string,
): Promise<{ exists: false } | { exists: true; createdAt: Date }> {
	const [row] = await db
		.select({ createdAt: serviceDeployHook.createdAt })
		.from(serviceDeployHook)
		.where(
			and(
				eq(serviceDeployHook.serviceId, serviceId),
				eq(serviceDeployHook.organizationId, organizationId),
			),
		)
		.limit(1);
	return row ? { exists: true, createdAt: row.createdAt } : { exists: false };
}

/**
 * Whether `token` is the token of the service's hook. An unknown service and a wrong token give the same answer,
 * and the comparison runs in constant time either way.
 */
export async function verifyDeployHook(
	db: Database,
	serviceId: string,
	token: string,
): Promise<boolean> {
	const [row] = await db
		.select({ tokenHash: serviceDeployHook.tokenHash })
		.from(serviceDeployHook)
		.where(eq(serviceDeployHook.serviceId, serviceId))
		.limit(1);
	const matches = safeEqual(row?.tokenHash ?? DECOY_HASH, sha256Hex(token));
	return row !== undefined && matches;
}
