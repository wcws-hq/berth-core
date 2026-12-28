import { z } from "zod";
import { MAX_PASSWORD, MIN_PASSWORD } from "@/features/setup/password";

/** What the server operator runs to print a reset link, as it is typed in the production install folder. */
export const RESET_COMMAND =
	"docker compose exec control-plane wcws reset-password --email <address>";

export const resetPasswordSchema = z
	.object({
		password: z
			.string()
			.min(MIN_PASSWORD, `Use at least ${MIN_PASSWORD} characters.`)
			.max(MAX_PASSWORD, `At most ${MAX_PASSWORD} characters.`),
		confirm: z.string(),
	})
	.refine((v) => v.password === v.confirm, {
		path: ["confirm"],
		message: "The passwords do not match.",
	});

export type ResetView =
	| { kind: "missing-token" }
	| { kind: "checking" }
	| { kind: "unavailable" }
	| { kind: "invalid" }
	| { kind: "form"; token: string; expiresAt: string | null };

export interface ResetViewInput {
	/** The token from the URL fragment, null when the link carried none. */
	token: string | null;
	checkPending: boolean;
	checkFailed: boolean;
	/** `passwordReset.check` result, undefined until it has loaded. */
	check: { valid: boolean; expiresAt: string | null } | undefined;
}

/** Decides which screen the reset page shows. A link that is not usable never offers the form. */
export function resolveResetView(input: ResetViewInput): ResetView {
	if (!input.token) return { kind: "missing-token" };
	if (input.checkPending) return { kind: "checking" };
	if (input.checkFailed || input.check === undefined) return { kind: "unavailable" };
	if (!input.check.valid) return { kind: "invalid" };
	return { kind: "form", token: input.token, expiresAt: input.check.expiresAt };
}

export type ResetFailure =
	| { kind: "invalid-link" }
	| { kind: "rate-limited"; message: string }
	| { kind: "fields"; fields: Record<string, string> }
	| { kind: "other"; message: string };

/** Maps a failed `passwordReset.redeem` call to what the page does next. */
export function classifyResetFailure(error: {
	code: string | undefined;
	message: string;
	issues: { path: string; message: string }[];
}): ResetFailure {
	if (error.code === "RATE_LIMITED" || error.message.startsWith("Too many")) {
		return { kind: "rate-limited", message: error.message };
	}
	if (error.issues.length > 0) {
		const fields: Record<string, string> = {};
		for (const i of error.issues) fields[i.path] ??= i.message;
		return { kind: "fields", fields };
	}
	if (error.code === "BAD_REQUEST") return { kind: "invalid-link" };
	return { kind: "other", message: error.message };
}

/** Whole minutes left until `expiresAt`, never below zero. */
export function minutesLeft(expiresAt: string, now = Date.now()): number {
	return Math.max(0, Math.ceil((new Date(expiresAt).getTime() - now) / 60_000));
}
