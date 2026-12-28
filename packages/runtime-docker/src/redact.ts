import { scrubString } from "@wcws/logger";

/** Removes known secret values (and token-shaped strings) from text that may reach deployment logs. */
export function redactSecrets(text: string, secretValues: string[]): string {
	let out = text;
	// Longest first so a secret that contains another one is not left half visible.
	for (const value of [...secretValues].sort((a, b) => b.length - a.length)) {
		if (value.length >= 4) out = out.split(value).join("[redacted]");
	}
	return scrubString(out);
}
