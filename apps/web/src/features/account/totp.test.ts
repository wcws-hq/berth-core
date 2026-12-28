import { describe, expect, it } from "vitest";
import { groupSecret, recoveryCodesText, totpSecretFromUri } from "./totp";

describe("totp helpers", () => {
	it("extracts the secret from an otpauth URI", () => {
		expect(
			totpSecretFromUri(
				"otpauth://totp/Berth:ada@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Berth",
			),
		).toBe("JBSWY3DPEHPK3PXP");
		expect(totpSecretFromUri("not a uri")).toBeNull();
	});
	it("groups the secret for manual entry", () => {
		expect(groupSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
	});
	it("formats recovery codes for download", () => {
		const text = recoveryCodesText(["aaaa-bbbb", "cccc-dddd"], "ada@example.com");
		expect(text).toContain("ada@example.com");
		expect(text).toContain("aaaa-bbbb\ncccc-dddd");
	});
});
