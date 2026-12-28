import { scrubString } from "@wcws/logger";

/** Values shorter than this are not redacted: they would mangle ordinary words. */
const MIN_REDACTED_LENGTH = 4;

/** Removes known secret values (longest first, so one that contains another is not left half visible) and token-shaped strings. */
export function redactValues(text: string, values: readonly string[]): string {
	let out = text;
	for (const value of [...values].sort((a, b) => b.length - a.length)) {
		if (value.length >= MIN_REDACTED_LENGTH) out = out.split(value).join("[redacted]");
	}
	return scrubString(out);
}
