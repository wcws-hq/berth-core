import { SLUG_RE } from "@wcws/shared";
import { z } from "zod";
import { MAX_PASSWORD, MIN_PASSWORD } from "./password";

/**
 * The setup URL carries the one-time token in the fragment (`/setup#token=...`) so it never reaches
 * a server log or a Referer header. Returns null when it is absent or blank.
 */
export function parseSetupFragment(hash: string): string | null {
	const raw = hash.startsWith("#") ? hash.slice(1) : hash;
	const token = new URLSearchParams(raw).get("token")?.trim();
	return token ? token : null;
}

export type SetupView =
	| { kind: "loading" }
	| { kind: "unavailable" }
	| { kind: "closed" }
	| { kind: "missing-token" }
	| { kind: "form"; token: string };

export interface SetupViewInput {
	statusPending: boolean;
	statusFailed: boolean;
	/** `setup.status.needsSetup`, undefined until it has loaded. */
	needsSetup: boolean | undefined;
	token: string | null;
}

/** Decides which screen the wizard shows. Closed beats everything: a finished instance never asks for a token. */
export function resolveSetupView(input: SetupViewInput): SetupView {
	if (input.statusPending) return { kind: "loading" };
	if (input.statusFailed || input.needsSetup === undefined) return { kind: "unavailable" };
	if (!input.needsSetup) return { kind: "closed" };
	if (!input.token) return { kind: "missing-token" };
	return { kind: "form", token: input.token };
}

export type SetupFailure =
	| { kind: "invalid-token" }
	| { kind: "closed" }
	| { kind: "rate-limited" }
	| { kind: "fields"; fields: Record<string, string> }
	| { kind: "other"; message: string };

/** Maps a failed `setup.complete` call to what the wizard should do next. */
export function classifySetupFailure(error: {
	code: string | undefined;
	message: string;
	issues: { path: string; message: string }[];
}): SetupFailure {
	switch (error.code) {
		case "FORBIDDEN":
			return { kind: "invalid-token" };
		case "CONFLICT":
			return { kind: "closed" };
		case "RATE_LIMITED":
			return { kind: "rate-limited" };
		default:
			break;
	}
	if (error.issues.length > 0) {
		const fields: Record<string, string> = {};
		for (const i of error.issues) fields[i.path] ??= i.message;
		return { kind: "fields", fields };
	}
	return { kind: "other", message: error.message };
}

export const ownerSchema = z
	.object({
		name: z.string().trim().min(1, "Enter your name.").max(100, "At most 100 characters."),
		email: z
			.string()
			.trim()
			.min(1, "Enter your email address.")
			.pipe(z.email("That does not look like an email address.")),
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

export const organizationSchema = z.object({
	organizationName: z
		.string()
		.trim()
		.min(1, "Enter an organization name.")
		.max(80, "At most 80 characters."),
});

/** Mirrors the API's slug derivation so the wizard can show the URL-safe name it will get. */
export function slugPreview(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48)
		.replace(/-+$/, "");
	return SLUG_RE.test(slug) ? slug : "org";
}
