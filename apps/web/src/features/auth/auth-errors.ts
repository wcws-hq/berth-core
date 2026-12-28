import { errorMessage } from "@/lib/errors";

interface ApiError {
	message?: string;
	code?: string;
	status?: number;
	statusText?: string;
}

const BY_CODE: Record<string, string> = {
	INVALID_EMAIL_OR_PASSWORD: "Email or password is incorrect.",
	INVALID_PASSWORD: "Email or password is incorrect.",
	USER_NOT_FOUND: "Email or password is incorrect.",
	INVALID_CODE: "That code is not valid. Check your authenticator app and try again.",
	INVALID_BACKUP_CODE: "That recovery code is not valid, or it was already used.",
	TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE: "Too many attempts. Sign in again to start over.",
	ACCOUNT_TEMPORARILY_LOCKED: "This account is locked for a few minutes after repeated failures.",
	INVALID_TWO_FACTOR_COOKIE: "Your sign-in expired. Enter your email and password again.",
	EMAIL_NOT_VERIFIED: "Verify your email address before signing in.",
};

/** Turns a Better Auth error into one clear sentence for the user. */
export function authErrorMessage(error: ApiError | null | undefined, fallback: string): string {
	if (!error) return fallback;
	if (error.code && BY_CODE[error.code]) return BY_CODE[error.code] ?? fallback;
	if (error.status === 429) return "Too many attempts. Wait a minute and try again.";
	if (error.status !== undefined && error.status >= 500) {
		return "The control plane returned an error. Try again in a moment.";
	}
	return errorMessage(error.message || error.statusText, fallback);
}

/** `fetch` rejected before any response: the API is down or unreachable. */
export function networkMessage(error: unknown): string {
	if (error instanceof TypeError)
		return "Cannot reach the control plane. Check that it is running.";
	return errorMessage(error, "Something went wrong. Try again.");
}
