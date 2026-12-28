import { describe, expect, it } from "vitest";
import { ssoErrorMessage, ssoStartUrl } from "./sso-model";

describe("single sign-on sign-in model", () => {
	it("maps every API reason to a sentence and unknown codes to a generic one", () => {
		for (const code of [
			"invalid",
			"denied",
			"disabled",
			"provider",
			"endpoint",
			"unverified",
			"domain",
			"exists",
			"removed",
			"mismatch",
			"role",
		]) {
			expect(ssoErrorMessage(code)).toBeTruthy();
		}
		expect(ssoErrorMessage("whatever")).toContain("failed");
		expect(ssoErrorMessage(null)).toBeNull();
	});

	it("builds start links that carry only a return path", () => {
		expect(ssoStartUrl("sso_1", "/")).toBe("/api/auth/sso/start?provider=sso_1");
		expect(ssoStartUrl("sso_1", "/projects")).toBe(
			"/api/auth/sso/start?provider=sso_1&next=%2Fprojects",
		);
		expect(ssoStartUrl("sso_1", "/", "link")).toContain("mode=link");
	});
});
