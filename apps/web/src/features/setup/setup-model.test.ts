import { describe, expect, it } from "vitest";
import { passwordStrength } from "./password";
import {
	classifySetupFailure,
	organizationSchema,
	ownerSchema,
	parseSetupFragment,
	resolveSetupView,
	slugPreview,
} from "./setup-model";

describe("parseSetupFragment", () => {
	it("reads the token from the fragment", () => {
		expect(parseSetupFragment("#token=abc123_-XYZ")).toBe("abc123_-XYZ");
		expect(parseSetupFragment("token=abc12345")).toBe("abc12345");
	});
	it("returns null for missing or blank tokens", () => {
		expect(parseSetupFragment("")).toBeNull();
		expect(parseSetupFragment("#")).toBeNull();
		expect(parseSetupFragment("#other=1")).toBeNull();
		expect(parseSetupFragment("#token=%20")).toBeNull();
	});
});

describe("resolveSetupView", () => {
	const base = { statusPending: false, statusFailed: false, needsSetup: true, token: "tok-12345" };
	it("walks the states in priority order", () => {
		expect(resolveSetupView({ ...base, statusPending: true, needsSetup: undefined }).kind).toBe(
			"loading",
		);
		expect(resolveSetupView({ ...base, statusFailed: true, needsSetup: undefined }).kind).toBe(
			"unavailable",
		);
		expect(resolveSetupView({ ...base, needsSetup: false }).kind).toBe("closed");
		expect(resolveSetupView({ ...base, needsSetup: false, token: null }).kind).toBe("closed");
		expect(resolveSetupView({ ...base, token: null }).kind).toBe("missing-token");
		expect(resolveSetupView(base)).toEqual({ kind: "form", token: "tok-12345" });
	});
});

describe("classifySetupFailure", () => {
	const err = (code: string | undefined, issues: { path: string; message: string }[] = []) => ({
		code,
		message: "boom",
		issues,
	});
	it("classifies API failures", () => {
		expect(classifySetupFailure(err("FORBIDDEN")).kind).toBe("invalid-token");
		expect(classifySetupFailure(err("CONFLICT")).kind).toBe("closed");
		expect(classifySetupFailure(err("RATE_LIMITED")).kind).toBe("rate-limited");
		expect(classifySetupFailure(err(undefined, [{ path: "email", message: "bad" }]))).toEqual({
			kind: "fields",
			fields: { email: "bad" },
		});
		expect(classifySetupFailure(err("INTERNAL"))).toEqual({ kind: "other", message: "boom" });
	});
});

describe("forms", () => {
	it("requires matching passwords of at least 12 characters", () => {
		const base = {
			name: "Ada",
			email: "ada@example.com",
			password: "correct horse battery",
			confirm: "",
		};
		const mismatch = ownerSchema.safeParse(base);
		expect(mismatch.success).toBe(false);
		expect(ownerSchema.safeParse({ ...base, confirm: base.password }).success).toBe(true);
		expect(ownerSchema.safeParse({ ...base, password: "short", confirm: "short" }).success).toBe(
			false,
		);
	});
	it("validates the organization name and derives a slug", () => {
		expect(organizationSchema.safeParse({ organizationName: "  " }).success).toBe(false);
		expect(slugPreview("Halloran Supply Co.")).toBe("halloran-supply-co");
		expect(slugPreview("***")).toBe("org");
	});
});

describe("passwordStrength", () => {
	it("blocks short passwords and rewards length and variety", () => {
		expect(passwordStrength("short").level).toBe(0);
		expect(passwordStrength("password1234").level).toBeLessThanOrEqual(2);
		expect(passwordStrength("correct-horse-battery-staple-9!").level).toBe(4);
		expect(passwordStrength("aaaaaaaaaaaaaaaa").level).toBeLessThanOrEqual(2);
	});
});
