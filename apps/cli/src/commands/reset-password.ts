import {
	appendAudit,
	firstOrganizationId,
	hasPasswordAccount,
	issuePasswordReset,
	PASSWORD_RESET_TTL_MS,
	passwordResetUrl,
	user,
} from "@wcws/db";
import { eq } from "drizzle-orm";
import { CliError, type CliSettings, withDb } from "../context";
import type { Io } from "../io";

export type AccountArgs = { email?: string; yes?: boolean };

/** The lower-cased address from `--email`, or a usage error. Shared with `reset-2fa`. */
export function requireEmail(args: AccountArgs, command: string): string {
	const email = args.email?.trim().toLowerCase();
	if (!email)
		throw new CliError(
			`--email <address> is required, e.g. wcws ${command} --email you@example.com`,
		);
	return email;
}

/**
 * Print a one-time link that lets one account choose a new password. Meant for the person who runs
 * the server: it works for owners too and needs no sign-in, only database access.
 */
export async function resetPassword(s: CliSettings, io: Io, args: AccountArgs): Promise<number> {
	const email = requireEmail(args, "reset-password");
	const issued = await withDb(s, async (h) => {
		const person = (
			await h.db
				.select({ id: user.id, email: user.email })
				.from(user)
				.where(eq(user.email, email))
				.limit(1)
		)[0];
		if (!person) throw new CliError(`No account with the email ${email}.`);
		if (!(await hasPasswordAccount(h.db, person.id))) {
			throw new CliError(`${email} signs in with single sign-on and has no password to reset.`);
		}
		return h.db.transaction(async (tx) => {
			const created = await issuePasswordReset(tx, {
				userId: person.id,
				via: "cli",
				issuedBy: null,
			});
			await appendAudit(tx, {
				organizationId: await firstOrganizationId(tx, person.id),
				actorType: "system",
				actorLabel: "wcws cli",
				action: "auth.password_reset_issue",
				resourceType: "user",
				resourceId: person.id,
				resourceName: person.email,
				metadata: {
					via: "cli",
					resetRef: created.id,
					expiresAt: created.expiresAt.toISOString(),
					ttlMinutes: PASSWORD_RESET_TTL_MS / 60_000,
				},
			});
			return created;
		});
	});
	io.err(
		`Password reset link for ${email}. Valid for ${PASSWORD_RESET_TTL_MS / 60_000} minutes, works once. Opening it signs everyone out of that account.`,
	);
	io.out(passwordResetUrl(s.baseUrl, issued.token));
	return 0;
}
