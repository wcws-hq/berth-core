import { describe, expect, it } from "vitest";
import { looksSecret } from "./env-secret";

describe("looksSecret", () => {
	it.each([
		"DB_PASSWORD",
		"POSTGRES_PASSWORD",
		"JWT_SECRET",
		"GITHUB_TOKEN",
		"STRIPE_API_KEY",
		"AWS_ACCESS_KEY_ID_SECRET",
		"SSH_PRIVATE_KEY",
		"ENCRYPTION_KEY",
		"SENTRY_DSN",
		"password",
	])("hides %s", (key) => {
		expect(looksSecret(key)).toBe(true);
	});

	it.each(["NODE_ENV", "LOG_LEVEL", "API_BASE_URL", "AUTHOR", "MONKEY", "PORT", ""])(
		"leaves %s visible",
		(key) => {
			expect(looksSecret(key)).toBe(false);
		},
	);

	it("leaves keys meant for the browser visible unless they say private", () => {
		expect(looksSecret("NEXT_PUBLIC_API_KEY")).toBe(false);
		expect(looksSecret("PUBLIC_PRIVATE_KEY")).toBe(true);
	});
});
