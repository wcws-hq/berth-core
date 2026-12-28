/** Names that nearly always hold a credential: password, token, secret, private key, API or access key, a trailing _KEY, a DSN. */
const SECRET_KEY =
	/PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE_?KEY|CREDENTIAL|API_?KEY|ACCESS_?KEY|_KEY$|^KEY$|DSN$/i;

/** A key that exists to be shipped to a browser (NEXT_PUBLIC_*, VITE_PUBLIC_*) is not a secret unless it says private. */
const PUBLIC_KEY = /PUBLIC/i;
const PRIVATE_KEY = /PRIVATE/i;

/** Whether an environment variable's name suggests its value is a credential, so the editor hides the value and points at secrets. */
export function looksSecret(key: string): boolean {
	const name = key.trim();
	if (name === "") return false;
	if (PUBLIC_KEY.test(name) && !PRIVATE_KEY.test(name)) return false;
	return SECRET_KEY.test(name);
}
