/** How a provider is connected: a GitHub App created from a manifest, or a pasted access token. */
export type ConnectMode = "app" | "token";

/** GitHub account and organization logins: letters, digits and single hyphens, at most 39 characters. */
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** Empty is fine (the app is created under the person's own account). */
export function validateOrganizationLogin(value: string): string | null {
	const login = value.trim();
	if (login === "") return null;
	return LOGIN_RE.test(login)
		? null
		: "Use the organization's login as it appears in its GitHub address.";
}

/** The form action GitHub expects: the target address with the signed state as a query parameter. */
export function manifestFormAction(postUrl: string, state: string): string {
	const url = new URL(postUrl);
	url.searchParams.set("state", state);
	return url.toString();
}

export interface GithubAppNotice {
	tone: "success" | "info" | "error";
	title: string;
	description?: string;
}

const REASONS: Record<string, string> = {
	signin: "Sign in to Berth, then start again.",
	forbidden: "Your account cannot connect Git providers in this organization.",
	expired: "The link expired or was already used. Start again from Connect provider.",
	github: "GitHub did not complete the request. Check the address of this server and try again.",
	unknown: "GitHub did not recognise that installation for this app. Start again.",
};

/** What to tell the person when the install flow sends them back to the providers page. */
export function githubAppNotice(params: URLSearchParams): GithubAppNotice | null {
	switch (params.get("githubApp")) {
		case "installed":
			return {
				tone: "success",
				title: "GitHub App connected",
				description: "Every repository you selected is ready. Webhooks are automatic.",
			};
		case "updated":
			return {
				tone: "success",
				title: "GitHub App updated",
				description: "The repository selection was refreshed.",
			};
		case "requested":
			return {
				tone: "info",
				title: "Installation requested",
				description:
					"An owner of the GitHub organization has to approve it. Connect again once they have.",
			};
		case "error":
			return {
				tone: "error",
				title: "GitHub App was not connected",
				description: REASONS[params.get("reason") ?? ""] ?? REASONS.github,
			};
		default:
			return null;
	}
}
