import { sha256Hex } from "@wcws/crypto";
import {
	account,
	appendAudit,
	endSessionsAndTrustedDevices,
	firstOrganizationId,
	hasPasswordAccount,
	issuePasswordReset,
	member,
	PASSWORD_RESET_TTL_MS,
	parsePasswordResetToken,
	passwordReset,
	passwordResetSecretMatches,
	passwordResetUrl,
	user,
} from "@wcws/db";
import { AppError } from "@wcws/shared";
import { and, eq, gt, isNull, ne } from "drizzle-orm";
import { resolvePermissions } from "../../access";
import { audit } from "../../audit";
import type { Context } from "../../context";
import type { OrgContext } from "../../trpc";
import { iso } from "../../util";

/** One message for every way a link can be bad, so nothing tells an outsider which part was wrong. */
export const INVALID_LINK_MESSAGE =
	"This reset link is not valid or has expired. Ask an administrator for a new one.";

const TOKEN_ATTEMPTS = { max: 8, windowSec: 900 } as const;

type AuditCtx = Pick<Context, "deps" | "requestId" | "ip" | "userAgent">;

/** A refused or failed step, recorded without any secret. Written outside any transaction so a rollback keeps it. */
async function auditFailure(
	ctx: AuditCtx,
	input: {
		stage: "issue" | "redeem";
		reason: string;
		actor?: { id: string; email: string; orgId: string } | undefined;
		resourceId?: string | null | undefined;
		resourceName?: string | undefined;
	},
): Promise<void> {
	await appendAudit(ctx.deps.db, {
		organizationId: input.actor?.orgId ?? null,
		actorType: input.actor ? "user" : "system",
		actorId: input.actor?.id ?? null,
		actorLabel: input.actor?.email ?? null,
		action: "auth.password_reset_failed",
		resourceType: input.stage === "issue" ? "user" : "password_reset",
		resourceId: input.resourceId ?? null,
		resourceName: input.resourceName ?? null,
		metadata: { stage: input.stage, reason: input.reason },
		ip: ctx.ip,
		userAgent: ctx.userAgent,
		requestId: ctx.requestId,
	});
}

/**
 * An admin creates a reset link for one member. Not for yourself (use the account page), not for an
 * owner unless the caller is one, and never for someone holding permissions the caller lacks.
 */
export async function createResetLink(ctx: OrgContext, userId: string) {
	const { db, config } = ctx.deps;
	const actor = { id: ctx.user.id, email: ctx.user.email, orgId: ctx.org.orgId };
	const refuse = async (
		reason: string,
		message: string,
		targetId: string,
		email: string,
	): Promise<never> => {
		await auditFailure(ctx, {
			stage: "issue",
			reason,
			actor,
			resourceId: targetId,
			resourceName: email,
		});
		throw new AppError("FORBIDDEN", message);
	};

	if (userId === ctx.user.id) {
		return refuse(
			"self",
			"You cannot create a reset link for yourself. Change your password under Account security.",
			userId,
			ctx.user.email,
		);
	}
	const target = (
		await db
			.select({ userId: user.id, email: user.email, role: member.role })
			.from(member)
			.innerJoin(user, eq(user.id, member.userId))
			.where(and(eq(member.organizationId, ctx.org.orgId), eq(member.userId, userId)))
			.limit(1)
	)[0];
	if (!target) throw new AppError("NOT_FOUND", "Member not found");
	// The caller can only judge the target's role in their own organization. Someone who is a member elsewhere may hold
	// far more there (an owner of another organization, say), and a reset link is a way into the whole account.
	const elsewhere = await db
		.select({ id: member.id })
		.from(member)
		.where(and(eq(member.userId, target.userId), ne(member.organizationId, ctx.org.orgId)))
		.limit(1);
	if (elsewhere.length > 0) {
		return refuse(
			"other_organization",
			"This person is a member of another organization as well, so an administrator here cannot create their reset link. The person who runs this server can print one.",
			target.userId,
			target.email,
		);
	}
	if (target.role === "owner" && ctx.org.role !== "owner") {
		return refuse(
			"owner_target",
			"Only owners can create a reset link for an owner.",
			target.userId,
			target.email,
		);
	}
	for (const p of await resolvePermissions(db, ctx.org.orgId, target.role)) {
		if (!ctx.perms.has(p)) {
			return refuse(
				"permissions",
				"You cannot reset the password of someone who holds permissions you do not hold.",
				target.userId,
				target.email,
			);
		}
	}
	if (!(await hasPasswordAccount(db, target.userId))) {
		throw new AppError(
			"BAD_REQUEST",
			"This person signs in with single sign-on and has no password to reset.",
		);
	}

	const issued = await db.transaction(async (tx) => {
		const created = await issuePasswordReset(tx, {
			userId: target.userId,
			via: "admin",
			issuedBy: ctx.user.id,
		});
		await audit.record(
			ctx,
			{
				action: "auth.password_reset_issue",
				resourceType: "user",
				resourceId: target.userId,
				resourceName: target.email,
				metadata: {
					via: "admin",
					resetRef: created.id,
					expiresAt: iso(created.expiresAt),
					ttlMinutes: PASSWORD_RESET_TTL_MS / 60_000,
				},
			},
			tx,
		);
		return created;
	});
	return {
		userId: target.userId,
		email: target.email,
		expiresAt: iso(issued.expiresAt),
		resetUrl: passwordResetUrl(config.baseUrl, issued.token),
	};
}

type LiveReset = { id: string; userId: string; expiresAt: Date };

/**
 * Look a presented token up. Every failure looks the same to the caller; the reason is for the audit
 * log only. The secret is compared in constant time, against a dummy when no row matches.
 */
async function findLiveReset(
	ctx: AuditCtx,
	token: string,
): Promise<{ live: LiveReset } | { reason: string; resetId?: string }> {
	const parsed = parsePasswordResetToken(token);
	if (!parsed) return { reason: "malformed" };
	const row = (
		await ctx.deps.db.select().from(passwordReset).where(eq(passwordReset.id, parsed.id)).limit(1)
	)[0];
	if (!row) {
		passwordResetSecretMatches(undefined, parsed.secret);
		return { reason: "unknown" };
	}
	if (!passwordResetSecretMatches(row, parsed.secret)) {
		return { reason: "wrong_secret", resetId: row.id };
	}
	if (row.usedAt) return { reason: "used", resetId: row.id };
	if (row.invalidatedAt) return { reason: "replaced", resetId: row.id };
	if (row.expiresAt.getTime() <= Date.now()) return { reason: "expired", resetId: row.id };
	return { live: { id: row.id, userId: row.userId, expiresAt: row.expiresAt } };
}

/** Public: is this link still usable? The same answer for every kind of bad link. */
export async function checkResetLink(
	ctx: Context,
	token: string,
): Promise<{ valid: boolean; expiresAt: string | null }> {
	const found = await findLiveReset(ctx, token);
	return "live" in found
		? { valid: true, expiresAt: iso(found.live.expiresAt) }
		: { valid: false, expiresAt: null };
}

/** Thrown inside the redeem transaction so the token is not spent when the password could not be changed. */
class RedeemRefused extends Error {
	constructor(readonly reason: string) {
		super(reason);
	}
}

/**
 * Public: spend a token to set a new password. One transaction claims the token (single use), writes
 * the password, ends every session and trusted device, and records the audit entry. Two-factor
 * secrets, recovery codes, passkeys and API keys are not touched.
 */
export async function redeemResetLink(
	ctx: Context,
	input: { token: string; password: string },
): Promise<{ ok: true }> {
	const { db, auth, limiter } = ctx.deps;
	const attempt = limiter.hit(
		`pwreset:token:${sha256Hex(input.token).slice(0, 32)}`,
		TOKEN_ATTEMPTS,
	);
	if (!attempt.ok) {
		throw new AppError(
			"RATE_LIMITED",
			`Too many attempts. Try again in ${attempt.retryAfterSec}s.`,
		);
	}
	const found = await findLiveReset(ctx, input.token);
	if (!("live" in found)) {
		await auditFailure(ctx, { stage: "redeem", reason: found.reason, resourceId: found.resetId });
		throw new AppError("BAD_REQUEST", INVALID_LINK_MESSAGE);
	}
	const { live } = found;
	const hash = await (await auth.$context).password.hash(input.password);

	try {
		await db.transaction(async (tx) => {
			const now = new Date();
			const claimed = await tx
				.update(passwordReset)
				.set({ usedAt: now })
				.where(
					and(
						eq(passwordReset.id, live.id),
						isNull(passwordReset.usedAt),
						isNull(passwordReset.invalidatedAt),
						gt(passwordReset.expiresAt, now),
					),
				)
				.returning({ issuedVia: passwordReset.issuedVia });
			const spent = claimed[0];
			if (!spent) throw new RedeemRefused("raced");
			const changed = await tx
				.update(account)
				.set({ password: hash, updatedAt: now })
				.where(and(eq(account.userId, live.userId), eq(account.providerId, "credential")))
				.returning({ id: account.id });
			if (changed.length === 0) throw new RedeemRefused("no_password_account");
			const person = (
				await tx
					.select({ email: user.email, twoFactorEnabled: user.twoFactorEnabled })
					.from(user)
					.where(eq(user.id, live.userId))
					.limit(1)
			)[0];
			if (!person) throw new RedeemRefused("user_gone");
			const sessionsEnded = await endSessionsAndTrustedDevices(tx, live.userId);
			await appendAudit(tx, {
				organizationId: await firstOrganizationId(tx, live.userId),
				actorType: "user",
				actorId: live.userId,
				actorLabel: person.email,
				action: "auth.password_reset_redeem",
				resourceType: "user",
				resourceId: live.userId,
				resourceName: person.email,
				metadata: {
					via: spent.issuedVia,
					resetRef: live.id,
					sessionsEnded,
					twoFactorKept: person.twoFactorEnabled === true,
				},
				ip: ctx.ip,
				userAgent: ctx.userAgent,
				requestId: ctx.requestId,
			});
		});
	} catch (err) {
		if (!(err instanceof RedeemRefused)) throw err;
		await auditFailure(ctx, { stage: "redeem", reason: err.reason, resourceId: live.id });
		throw new AppError("BAD_REQUEST", INVALID_LINK_MESSAGE);
	}
	return { ok: true };
}
