import type { Resolved } from "./interpolate";

const SECRET_KEY =
	/(PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|PRIVATE_?KEY|API_?KEY|ACCESS_?KEY|ENCRYPTION_?KEY|SIGNING_?KEY|_KEY$|^KEY$|SALT|CREDENTIAL|JWT|_PASS$|^PASS$|PWD|DSN)/i;
const NOT_SECRET_KEY = /(_FILE|_PATH|_ENABLED|_ENABLE|_EXPIR\w*|_TTL|_LENGTH|_HEADER|_NAME|_URL)$/i;
const BENIGN_VALUE = /^(true|false|yes|no|none|disabled|enabled|\d+[a-z]{0,2})$/i;
const URL_WITH_CREDENTIALS = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i;

/** Anchored on "://" so large file contents cannot trigger quadratic scanning. */
export const CONTENT_CREDENTIALS = /:\/\/[^\s/:@]+:[^\s/@]+@/;

/** Whether a variable holds a credential: it then becomes an environment secret instead of plain spec text. */
export function isSecretEntry(key: string, value: Resolved): boolean {
	if (value.text === "") return false;
	if (value.generated || URL_WITH_CREDENTIALS.test(value.text)) return true;
	if (NOT_SECRET_KEY.test(key) || !SECRET_KEY.test(key)) return false;
	return !BENIGN_VALUE.test(value.text);
}

/** Plain text version of `isSecretEntry`, for callers that have no interpolation result (exports, forms). */
export function looksLikeSecret(key: string, value: string): boolean {
	return isSecretEntry(key, { text: value, generated: false, origin: null });
}
