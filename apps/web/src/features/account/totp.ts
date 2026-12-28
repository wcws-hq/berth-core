/** Base32 secret from an `otpauth://totp/...?secret=...` URI, for authenticator apps that cannot scan. */
export function totpSecretFromUri(uri: string): string | null {
	try {
		return new URL(uri).searchParams.get("secret");
	} catch {
		return null;
	}
}

/** Groups the secret in fours so it can be typed by hand. */
export function groupSecret(secret: string): string {
	return secret.replace(/(.{4})/g, "$1 ").trim();
}

export function recoveryCodesText(codes: readonly string[], account: string): string {
	return [
		`Berth recovery codes for ${account}`,
		"Each code works once. Keep them somewhere safe and offline.",
		"",
		...codes,
		"",
	].join("\n");
}
