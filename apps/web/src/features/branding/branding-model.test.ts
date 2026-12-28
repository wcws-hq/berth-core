import { describe, expect, it } from "vitest";
import {
	accentState,
	accentStyle,
	BUILT_IN_BRANDING,
	checkAssetFile,
	draftFromBranding,
	parseBrandingDraft,
	safeFooterLinks,
	toBase64,
} from "./branding-model";

const draft = () => draftFromBranding(BUILT_IN_BRANDING);

describe("branding form model", () => {
	it("round-trips the built-in branding", () => {
		const parsed = parseBrandingDraft(draft());
		expect(parsed.ok && parsed.value.accentColor).toBeNull();
	});

	it("normalizes a short accent and refuses a dark or malformed one with the API's rule", () => {
		const ok = parseBrandingDraft({ ...draft(), accentColor: "#3DF" });
		expect(ok.ok && ok.value.accentColor).toBe("#33ddff");
		for (const accentColor of ["#101010", "red", "#12"]) {
			const bad = parseBrandingDraft({ ...draft(), accentColor });
			expect(bad.ok).toBe(false);
			expect(!bad.ok && bad.errors.accentColor).toBeTruthy();
		}
	});

	it("reports footer link problems by row", () => {
		const bad = parseBrandingDraft({
			...draft(),
			footerLinks: [{ label: "x", url: "http://a.example" }],
		});
		expect(!bad.ok && bad.errors["footerLinks.0.url"]).toBeTruthy();
	});

	it("classifies accents for the hint and falls back to no style when unusable", () => {
		expect(accentState("").state).toBe("empty");
		expect(accentState("nope").state).toBe("invalid");
		expect(accentState("#111111").state).toBe("low-contrast");
		expect(accentState("#3ddc97").state).toBe("ok");
		expect(accentStyle("#111111")).toEqual({});
		expect(accentStyle("#3ddc97")).toMatchObject({ "--accent": "#3ddc97" });
	});

	it("keeps only https footer links and checks files before reading them", () => {
		expect(
			safeFooterLinks([
				{ label: "a", url: "https://a.example" },
				{ label: "b", url: "javascript:alert(1)" },
			]),
		).toHaveLength(1);
		expect(checkAssetFile({ size: 0, type: "image/png", name: "a.png" }).ok).toBe(false);
		expect(checkAssetFile({ size: 300 * 1024, type: "image/png", name: "a.png" }).ok).toBe(false);
		expect(checkAssetFile({ size: 10, type: "text/html", name: "a.html" }).ok).toBe(false);
		expect(checkAssetFile({ size: 10, type: "image/svg+xml", name: "a.svg" }).ok).toBe(true);
		expect(toBase64(new Uint8Array([104, 105]))).toBe("aGk=");
	});
});
