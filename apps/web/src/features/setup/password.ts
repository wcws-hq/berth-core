export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 128;

type StrengthLevel = 0 | 1 | 2 | 3 | 4;

export interface Strength {
	level: StrengthLevel;
	label: "Too short" | "Weak" | "Fair" | "Good" | "Strong";
	/** What would improve it, empty when strong. */
	hints: string[];
}

const COMMON = /(password|passw0rd|qwerty|letmein|admin|welcome|123456|iloveyou|changeme)/i;

/**
 * Heuristic meter for the UI only; the server enforces the 12..128 length rule. Level 0 means the
 * password cannot be submitted.
 */
export function passwordStrength(password: string): Strength {
	if (password.length < MIN_PASSWORD) {
		return {
			level: 0,
			label: "Too short",
			hints: [`Use at least ${MIN_PASSWORD} characters (${MIN_PASSWORD - password.length} more).`],
		};
	}
	const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
	const unique = new Set(password).size;
	const hints: string[] = [];
	let points = 0;
	if (password.length >= 16) points += 1;
	if (password.length >= 24) points += 1;
	if (classes >= 3) points += 1;
	if (classes === 4) points += 1;
	if (unique >= 10) points += 1;
	if (unique < 6) points -= 2;
	if (COMMON.test(password)) {
		points -= 2;
		hints.push("Avoid common words and sequences.");
	}
	if (/(.)\1{3,}/.test(password)) {
		points -= 1;
		hints.push("Avoid long runs of the same character.");
	}
	if (password.length < 16) hints.push("A longer passphrase is stronger than a complex short one.");
	if (classes < 3) hints.push("Mix letters, digits and symbols.");

	const level = Math.max(1, Math.min(4, Math.ceil(points / 1.25))) as StrengthLevel;
	const label = (["Too short", "Weak", "Fair", "Good", "Strong"] as const)[level];
	return { level, label, hints: level === 4 ? [] : hints };
}
