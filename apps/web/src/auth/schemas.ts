import { z } from "zod";

export const signInSchema = z.object({
	email: z
		.string()
		.trim()
		.min(1, "Enter your email address.")
		.pipe(z.email("That does not look like an email address.")),
	password: z.string().min(1, "Enter your password."),
});

export const totpSchema = z.object({
	code: z
		.string()
		.trim()
		.regex(/^\d{6}$/, "Enter the 6-digit code from your authenticator app."),
});

export const recoverySchema = z.object({
	code: z
		.string()
		.trim()
		.min(8, "Recovery codes are at least 8 characters.")
		.max(64, "That recovery code is too long."),
});

export type FieldErrors<T extends string> = Partial<Record<T, string>>;

/** Flattens a zod failure to the first message per field. */
export function fieldErrors<T extends string>(error: z.ZodError): FieldErrors<T> {
	const out: FieldErrors<T> = {};
	for (const issue of error.issues) {
		const key = String(issue.path[0] ?? "") as T;
		if (key && out[key] === undefined) out[key] = issue.message;
	}
	return out;
}
