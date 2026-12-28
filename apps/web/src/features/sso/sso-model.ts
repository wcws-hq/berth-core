/** One sentence per reason the API gives for a refused single sign-on. The codes come from `login.ts`. */
const SSO_ERROR_MESSAGES: Record<string, string> = {
	invalid: "That sign-in could not be completed. Start again from the sign-in page.",
	denied: "The identity provider did not let you in.",
	disabled: "That sign-in option is turned off.",
	provider:
		"The identity provider could not be reached or reported a problem. Try again in a moment.",
	endpoint:
		"The identity provider changed where it receives sign-ins. An administrator has to review the provider before you can use it.",
	unverified: "The identity provider has not verified your email address.",
	domain: "Your email address is not on the list of domains allowed for this sign-in.",
	exists:
		"An account with your email address already exists. Sign in with your password, then link the provider under Account security.",
	removed: "Your account is no longer a member of this organization.",
	mismatch: "The identity provider knows you under a different email than this account.",
	role: "The sign-in is set up with a role that does not exist anymore. Ask an administrator to review it.",
};

const FALLBACK = "Single sign-on failed. Try again, or ask an administrator.";

/** What to tell the person who comes back from a failed sign-in; unknown codes get the generic sentence. */
export function ssoErrorMessage(code: string | null | undefined): string | null {
	if (code === null || code === undefined || code === "") return null;
	return SSO_ERROR_MESSAGES[code] ?? FALLBACK;
}

/** The API path that starts a sign-in. A full page navigation, never fetch: the provider redirects the browser. */
export function ssoStartUrl(
	providerId: string,
	next: string,
	mode: "login" | "link" = "login",
): string {
	const params = new URLSearchParams({ provider: providerId });
	if (next && next !== "/") params.set("next", next);
	if (mode === "link") params.set("mode", "link");
	return `/api/auth/sso/start?${params}`;
}
