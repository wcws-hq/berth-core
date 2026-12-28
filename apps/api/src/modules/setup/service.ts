import { safeEqual } from "@wcws/crypto";
import {
	appendAudit,
	instanceSetting,
	isSetupComplete,
	member,
	organization,
	readSetupToken,
	removeSetupToken,
	SETUP_DONE_KEY,
	user,
} from "@wcws/db";
import { getLogger } from "@wcws/logger";
import { AppError, newId } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { createPasswordUser } from "../../auth";
import type { Context } from "../../context";
import { signInAndForwardCookies } from "../../session";

const log = getLogger("setup");

export type SetupInput = {
	token: string;
	name: string;
	email: string;
	password: string;
	organizationName: string;
	organizationSlug: string;
};

/**
 * First-run setup: validates the one-time token, creates the owner, the organization and the first
 * session, then closes setup for good. Serialised with a session-level advisory lock so two
 * concurrent attempts cannot both succeed.
 */
export async function completeSetup(
	ctx: Context,
	input: SetupInput,
): Promise<{ organizationId: string }> {
	const { db, sql } = ctx.deps.handle;
	const dataDir = ctx.deps.config.dataDir;
	const lock = await sql.reserve();
	try {
		await lock`select pg_advisory_lock(hashtext('wcws.setup'))`;
		if (await isSetupComplete(db))
			throw new AppError("CONFLICT", "Setup has already been completed");
		const expected = readSetupToken(dataDir);
		if (!expected || !safeEqual(input.token, expected)) {
			log.warn({ ip: ctx.ip }, "setup attempted with an invalid token");
			throw new AppError("FORBIDDEN", "Invalid setup token");
		}

		const owner = await createPasswordUser(ctx.deps.auth, {
			name: input.name,
			email: input.email,
			password: input.password,
		});
		const organizationId = newId("org");
		try {
			await db.transaction(async (tx) => {
				await tx.insert(organization).values({
					id: organizationId,
					name: input.organizationName,
					slug: input.organizationSlug,
					isOperator: true,
				});
				await tx.insert(member).values({
					id: newId("mem"),
					organizationId,
					userId: owner.id,
					role: "owner",
				});
				await tx
					.insert(instanceSetting)
					.values({ key: SETUP_DONE_KEY, value: { at: new Date().toISOString() } });
				await appendAudit(tx, {
					organizationId,
					actorType: "user",
					actorId: owner.id,
					actorLabel: owner.email,
					action: "auth.setup_completed",
					resourceType: "organization",
					resourceId: organizationId,
					resourceName: input.organizationName,
					ip: ctx.ip,
					userAgent: ctx.userAgent,
					requestId: ctx.requestId,
				});
			});
		} catch (err) {
			await db.delete(user).where(eq(user.id, owner.id));
			throw err;
		}
		removeSetupToken(dataDir);
		await signInAndForwardCookies(ctx, owner.email, input.password);
		log.info({ organizationId }, "setup completed");
		return { organizationId };
	} finally {
		await lock`select pg_advisory_unlock(hashtext('wcws.setup'))`.catch((err: unknown) => {
			log.error({ err }, "failed to release setup lock");
		});
		lock.release();
	}
}
