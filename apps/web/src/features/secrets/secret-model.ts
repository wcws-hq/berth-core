import { z } from "zod";

/** How long a revealed value stays on screen before it is masked again. */
export const REVEAL_AUTO_HIDE_MS = 15_000;

/** Mirrors the API's secret name rule so mistakes show up before a round trip. */
const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const MAX_SECRET_VALUE = 65_536;

const secretNameSchema = z
	.string()
	.regex(SECRET_NAME_RE, "Use letters, digits, dot, dash and underscore (up to 128).");

export const secretValueSchema = z
	.string()
	.min(1, "Enter a value.")
	.max(MAX_SECRET_VALUE, "Values can be up to 64 KiB.");

export const createSecretSchema = z.object({ name: secretNameSchema, value: secretValueSchema });

/** First message per field, for rendering under inputs. */
export function fieldMessages(error: z.ZodError): Record<string, string> {
	const out: Record<string, string> = {};
	for (const issue of error.issues) {
		const key = String(issue.path[0] ?? "");
		out[key] ??= issue.message;
	}
	return out;
}
