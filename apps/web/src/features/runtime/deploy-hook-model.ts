/** The command a tool runs to deploy through the hook. */
export const hookCurl = (url: string): string => `curl -X POST "${url}"`;

/** What the hook panel says about the hook it knows about. The token itself is never known after it is shown. */
export function hookSummary(
	info: { exists: boolean; createdAt: string | null } | undefined,
): string {
	if (!info) return "Loading the deploy hook.";
	if (!info.exists || !info.createdAt) return "No deploy hook yet.";
	return `A deploy hook exists, made ${new Date(info.createdAt).toLocaleString()}. Its URL is shown only when it is made.`;
}
