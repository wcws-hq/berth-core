import { appendAudit, disableTwoFactor, firstOrganizationId, user } from "@wcws/db";
import { eq } from "drizzle-orm";
import { CliError, type CliSettings, withDb } from "../context";
import type { Io } from "../io";
import { type AccountArgs, requireEmail } from "./reset-password";

/**
 * Turn two-factor authentication off for one account (lost phone and lost recovery codes). It needs
 * `--yes`: the account then signs in with its password alone until it enrols again.
 */
export async function reset2fa(s: CliSettings, io: Io, args: AccountArgs): Promise<number> {
	const email = requireEmail(args, "reset-2fa");
	if (!args.yes) {
		throw new CliError(
			`This turns off two-factor authentication for ${email}, so the account can sign in with its password alone until it enrols again. Run the command again with --yes to confirm.`,
		);
	}
	const changed = await withDb(s, (h) =>
		h.db.transaction(async (tx) => {
			const person = (
				await tx
					.select({ id: user.id, email: user.email })
					.from(user)
					.where(eq(user.email, email))
					.limit(1)
			)[0];
			if (!person) throw new CliError(`No account with the email ${email}.`);
			const removed = await disableTwoFactor(tx, person.id);
			if (!removed) return false;
			await appendAudit(tx, {
				organizationId: await firstOrganizationId(tx, person.id),
				actorType: "system",
				actorLabel: "wcws cli",
				action: "auth.2fa_reset",
				resourceType: "user",
				resourceId: person.id,
				resourceName: person.email,
				metadata: { via: "cli" },
			});
			return true;
		}),
	);
	io.out(
		changed
			? `Two-factor authentication is off for ${email}. Passkeys and the password are unchanged.`
			: `Two-factor authentication was not turned on for ${email}. Nothing changed.`,
	);
	return 0;
}
