/** What the operator has to configure on the Git host so deliveries pass verification. Shown by `gitProvider.webhookInfo`. */
export type WebhookSetup = {
	contentType: "application/json";
	events: string[];
	/** Human description of how the secret is presented, for the settings screen. */
	authentication: string;
};

export function webhookSetup(kind: string): WebhookSetup {
	switch (kind) {
		case "github":
			return {
				contentType: "application/json",
				events: ["push", "pull_request"],
				authentication: "Set the secret field; GitHub signs each delivery (X-Hub-Signature-256).",
			};
		case "gitlab":
			return {
				contentType: "application/json",
				events: ["Push events", "Merge request events"],
				authentication: "Set the Secret token field; GitLab sends it as X-Gitlab-Token.",
			};
		case "gitea":
			return {
				contentType: "application/json",
				events: ["Push", "Pull request"],
				authentication: "Set the secret field; Gitea signs each delivery (X-Gitea-Signature).",
			};
		case "bitbucket":
			return {
				contentType: "application/json",
				events: [
					"Repository push",
					"Pull request created",
					"Pull request updated",
					"Pull request merged",
					"Pull request declined",
				],
				authentication: "Set the secret field; Bitbucket signs each delivery (X-Hub-Signature).",
			};
		default:
			return {
				contentType: "application/json",
				events: ["push"],
				authentication:
					"Send a GitHub-compatible push payload signed with X-Hub-Signature-256, or the secret in X-Webhook-Token.",
			};
	}
}
