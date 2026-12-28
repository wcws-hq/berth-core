import { describe, expect, it } from "vitest";
import {
	classifyResetFailure,
	minutesLeft,
	RESET_COMMAND,
	resetPasswordSchema,
	resolveResetView,
} from "./reset-model";

describe("resolveResetView", () => {
	const base = {
		token: "prs_abc.secret",
		checkPending: false,
		checkFailed: false,
		check: { valid: true, expiresAt: "2030-01-01T00:00:00.000Z" },
	};

	it("walks the states in priority order", () => {
		expect(resolveResetView({ ...base, token: null, checkPending: true }).kind).toBe(
			"missing-token",
		);
		expect(resolveResetView({ ...base, checkPending: true, check: undefined }).kind).toBe(
			"checking",
		);
		expect(resolveResetView({ ...base, checkFailed: true, check: undefined }).kind).toBe(
			"unavailable",
		);
		expect(resolveResetView({ ...base, check: { valid: false, expiresAt: null } }).kind).toBe(
			"invalid",
		);
		expect(resolveResetView(base)).toEqual({
			kind: "form",
			token: "prs_abc.secret",
			expiresAt: "2030-01-01T00:00:00.000Z",
		});
	});
});

describe("resetPasswordSchema", () => {
	it("needs 12 to 128 characters and a matching confirmation", () => {
		const ok = { password: "twelve chars!", confirm: "twelve chars!" };
		expect(resetPasswordSchema.safeParse(ok).success).toBe(true);
		expect(resetPasswordSchema.safeParse({ ...ok, confirm: "different one!" }).success).toBe(false);
		expect(resetPasswordSchema.safeParse({ password: "short", confirm: "short" }).success).toBe(
			false,
		);
		const long = "x".repeat(129);
		expect(resetPasswordSchema.safeParse({ password: long, confirm: long }).success).toBe(false);
	});
});

describe("classifyResetFailure", () => {
	const issues: { path: string; message: string }[] = [];
	it("recognises rate limits from either layer", () => {
		expect(
			classifyResetFailure({ code: "RATE_LIMITED", message: "Too many attempts.", issues }).kind,
		).toBe("rate-limited");
		expect(
			classifyResetFailure({
				code: undefined,
				message: "Too many requests. Try again in 9s.",
				issues,
			}).kind,
		).toBe("rate-limited");
	});
	it("reads field problems before the generic bad request", () => {
		expect(
			classifyResetFailure({
				code: "BAD_REQUEST",
				message: "Invalid input",
				issues: [{ path: "password", message: "at least 12 characters" }],
			}),
		).toEqual({ kind: "fields", fields: { password: "at least 12 characters" } });
	});
	it("treats a bad request without field issues as a dead link, anything else as other", () => {
		expect(classifyResetFailure({ code: "BAD_REQUEST", message: "x", issues }).kind).toBe(
			"invalid-link",
		);
		expect(classifyResetFailure({ code: undefined, message: "Boom", issues })).toEqual({
			kind: "other",
			message: "Boom",
		});
	});
});

describe("minutesLeft", () => {
	it("rounds up and never goes negative", () => {
		const now = Date.parse("2030-01-01T00:00:00.000Z");
		expect(minutesLeft("2030-01-01T00:30:00.000Z", now)).toBe(30);
		expect(minutesLeft("2030-01-01T00:00:01.000Z", now)).toBe(1);
		expect(minutesLeft("2029-12-31T23:00:00.000Z", now)).toBe(0);
	});
});

describe("RESET_COMMAND", () => {
	it("is the docker compose form that runs inside the control plane container", () => {
		expect(RESET_COMMAND).toBe(
			"docker compose exec control-plane wcws reset-password --email <address>",
		);
	});
});
