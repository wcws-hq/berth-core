import { sha256Hex } from "@wcws/crypto";
import { describe, expect, it } from "vitest";
import {
	PASSWORD_RESET_TTL_MS,
	parsePasswordResetToken,
	passwordResetSecretMatches,
	passwordResetUrl,
} from "../src/account-recovery";

describe("password reset tokens", () => {
	it("lives for 30 minutes", () => {
		expect(PASSWORD_RESET_TTL_MS).toBe(30 * 60_000);
	});

	it("splits a token into its public id and its secret, and refuses anything else", () => {
		expect(parsePasswordResetToken("prs_ABC.secret")).toEqual({ id: "prs_ABC", secret: "secret" });
		for (const bad of ["", "prs_ABC", "prs_ABC.", ".secret", "usr_ABC.secret", "no-dot-here"]) {
			expect(parsePasswordResetToken(bad)).toBeNull();
		}
	});

	it("matches only the exact secret, and never when there is no row", () => {
		const row = { tokenHash: sha256Hex("right") };
		expect(passwordResetSecretMatches(row, "right")).toBe(true);
		expect(passwordResetSecretMatches(row, "wrong")).toBe(false);
		expect(passwordResetSecretMatches(undefined, "right")).toBe(false);
	});

	it("puts the token in the fragment, whatever the base URL ends with", () => {
		expect(passwordResetUrl("https://berth.example.com/", "prs_A.b")).toBe(
			"https://berth.example.com/reset-password#token=prs_A.b",
		);
	});
});
