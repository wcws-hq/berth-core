export const GIT_KINDS = ["github", "gitlab", "gitea", "bitbucket", "generic"] as const;
export type GitKind = (typeof GIT_KINDS)[number];

export interface GitKindInfo {
	label: string;
	/** `required`: cannot be created without a server URL. `optional`: only for self-hosted servers. */
	baseUrl: "none" | "optional" | "required";
	usernameRequired: boolean;
	tokenLabel: string;
	tokenHelper: string;
	baseUrlPlaceholder: string;
}

export const GIT_KIND_INFO: Record<GitKind, GitKindInfo> = {
	github: {
		label: "GitHub",
		baseUrl: "optional",
		usernameRequired: false,
		tokenLabel: "Personal access token",
		tokenHelper: "A fine-grained or classic token with read access to the repositories you deploy.",
		baseUrlPlaceholder: "https://github.example.com",
	},
	gitlab: {
		label: "GitLab",
		baseUrl: "optional",
		usernameRequired: false,
		tokenLabel: "Access token",
		tokenHelper: "A personal or project token with the read_api and read_repository scopes.",
		baseUrlPlaceholder: "https://gitlab.example.com",
	},
	gitea: {
		label: "Gitea",
		baseUrl: "required",
		usernameRequired: false,
		tokenLabel: "Access token",
		tokenHelper: "A token with read access to repositories.",
		baseUrlPlaceholder: "https://git.example.com",
	},
	bitbucket: {
		label: "Bitbucket",
		baseUrl: "none",
		usernameRequired: true,
		tokenLabel: "App password",
		tokenHelper: "An app password with repository read access, created for the username above.",
		baseUrlPlaceholder: "",
	},
	generic: {
		label: "Generic Git",
		baseUrl: "required",
		usernameRequired: false,
		tokenLabel: "Access token",
		tokenHelper:
			"Sent as the HTTP password when cloning over https. Repositories cannot be browsed.",
		baseUrlPlaceholder: "https://git.example.com",
	},
};

export interface GitFormValues {
	name: string;
	kind: GitKind;
	baseUrl: string;
	username: string;
	token: string;
}

export type GitFormErrors = Partial<Record<keyof GitFormValues, string>>;

export function validateGitForm(values: GitFormValues): GitFormErrors {
	const info = GIT_KIND_INFO[values.kind];
	const errors: GitFormErrors = {};
	const name = values.name.trim();
	if (name === "") errors.name = "Give the provider a name.";
	else if (name.length > 64) errors.name = "At most 64 characters.";

	const baseUrl = values.baseUrl.trim();
	if (info.baseUrl === "required" && baseUrl === "") {
		errors.baseUrl = `${info.label} needs the address of your server.`;
	} else if (baseUrl !== "") {
		try {
			if (new URL(baseUrl).protocol !== "https:")
				errors.baseUrl = "The server address must use https.";
		} catch {
			errors.baseUrl = "Enter a full address, for example https://git.example.com.";
		}
	}

	if (info.usernameRequired && values.username.trim() === "") {
		errors.username = "Bitbucket needs the account username that owns the app password.";
	}
	if (values.token === "") errors.token = `Enter the ${info.tokenLabel.toLowerCase()}.`;
	return errors;
}

/** The create input: server URL only for kinds that take one, username only when it matters. */
export function gitCreateInput(values: GitFormValues): {
	name: string;
	kind: GitKind;
	token: string;
	baseUrl?: string;
	username?: string;
} {
	const info = GIT_KIND_INFO[values.kind];
	const baseUrl = values.baseUrl.trim();
	const username = values.username.trim();
	return {
		name: values.name.trim(),
		kind: values.kind,
		token: values.token,
		...(info.baseUrl !== "none" && baseUrl !== "" ? { baseUrl } : {}),
		...(username !== "" && (info.usernameRequired || values.kind === "generic")
			? { username }
			: {}),
	};
}

export type DeliveryStatus = "received" | "processed" | "ignored" | "failed";

export const DELIVERY_TONE: Record<DeliveryStatus, "neutral" | "success" | "warn" | "danger"> = {
	received: "neutral",
	processed: "success",
	ignored: "warn",
	failed: "danger",
};

/** Browsing needs a provider API; generic hosts only support cloning. */
export const canBrowse = (kind: GitKind): boolean => kind !== "generic";

/**
 * The `owner/name` path of a repository URL: trailing slashes and `.git` removed, nested GitLab
 * groups kept whole. Null when the text is not an http(s) URL with at least owner and name.
 */
export function repositoryPath(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	const path = parsed.pathname
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.replace(/^\/+|\/+$/g, "");
	return path.split("/").filter(Boolean).length >= 2 ? path : null;
}
