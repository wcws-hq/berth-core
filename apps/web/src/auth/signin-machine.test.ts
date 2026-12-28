import { describe, expect, it } from "vitest";
import {
	initialSignInState,
	type SignInEvent,
	type SignInState,
	signInReducer,
} from "./signin-machine";

const run = (events: SignInEvent[], from: SignInState = initialSignInState) =>
	events.reduce(signInReducer, from);

describe("signInReducer", () => {
	it("starts idle on the credentials step", () => {
		expect(initialSignInState).toEqual({ step: "credentials", busy: "idle", error: null });
	});

	it("goes busy on a password submit and clears an old error", () => {
		const failed = run([{ type: "SUBMIT_PASSWORD" }, { type: "FAILED", message: "nope" }]);
		expect(failed).toEqual({ step: "credentials", busy: "idle", error: "nope" });
		expect(run([{ type: "SUBMIT_PASSWORD" }], failed)).toEqual({
			step: "credentials",
			busy: "password",
			error: null,
		});
	});

	it("ignores a second submit while one is in flight", () => {
		const busy = run([{ type: "SUBMIT_PASSWORD" }]);
		expect(signInReducer(busy, { type: "SUBMIT_PASSWORD" })).toBe(busy);
		expect(signInReducer(busy, { type: "SUBMIT_PASSKEY" })).toBe(busy);
	});

	it("moves to the TOTP step when the server asks for two-factor", () => {
		const state = run([
			{ type: "SUBMIT_PASSWORD" },
			{ type: "TWO_FACTOR_REQUIRED", methods: ["totp"] },
		]);
		expect(state).toEqual({
			step: "two-factor",
			method: "totp",
			busy: false,
			error: null,
			available: ["totp"],
		});
	});

	it("does not enter two-factor without a pending password submit", () => {
		expect(run([{ type: "TWO_FACTOR_REQUIRED" }])).toBe(initialSignInState);
	});

	it("keeps the user on the code step after a wrong code and surfaces the message", () => {
		const state = run([
			{ type: "SUBMIT_PASSWORD" },
			{ type: "TWO_FACTOR_REQUIRED" },
			{ type: "SUBMIT_CODE" },
			{ type: "FAILED", message: "Invalid code" },
		]);
		expect(state).toMatchObject({ step: "two-factor", busy: false, error: "Invalid code" });
	});

	it("switches between authenticator and recovery code and clears the error", () => {
		const failed = run([
			{ type: "SUBMIT_PASSWORD" },
			{ type: "TWO_FACTOR_REQUIRED" },
			{ type: "SUBMIT_CODE" },
			{ type: "FAILED", message: "Invalid code" },
		]);
		const recovery = signInReducer(failed, { type: "SWITCH_METHOD", method: "recovery" });
		expect(recovery).toMatchObject({ method: "recovery", error: null });
		expect(signInReducer(recovery, { type: "SWITCH_METHOD", method: "totp" })).toMatchObject({
			method: "totp",
		});
	});

	it("cannot switch method or go back while verifying", () => {
		const verifying = run([
			{ type: "SUBMIT_PASSWORD" },
			{ type: "TWO_FACTOR_REQUIRED" },
			{ type: "SUBMIT_CODE" },
		]);
		expect(signInReducer(verifying, { type: "SWITCH_METHOD", method: "recovery" })).toBe(verifying);
		expect(signInReducer(verifying, { type: "BACK_TO_CREDENTIALS" })).toBe(verifying);
		expect(signInReducer(verifying, { type: "SUBMIT_CODE" })).toBe(verifying);
	});

	it("returns to a clean credentials step on back", () => {
		const state = run([
			{ type: "SUBMIT_PASSWORD" },
			{ type: "TWO_FACTOR_REQUIRED" },
			{ type: "BACK_TO_CREDENTIALS" },
		]);
		expect(state).toEqual(initialSignInState);
	});

	it("finishes after a verified code", () => {
		const state = run([
			{ type: "SUBMIT_PASSWORD" },
			{ type: "TWO_FACTOR_REQUIRED" },
			{ type: "SUBMIT_CODE" },
			{ type: "SUCCEEDED" },
		]);
		expect(state).toEqual({ step: "done" });
	});

	it("finishes a passkey sign-in without a second factor", () => {
		expect(run([{ type: "SUBMIT_PASSKEY" }, { type: "SUCCEEDED" }])).toEqual({ step: "done" });
	});

	it("ignores stray outcomes while idle", () => {
		expect(run([{ type: "SUCCEEDED" }])).toBe(initialSignInState);
		expect(run([{ type: "FAILED", message: "late" }])).toBe(initialSignInState);
	});

	it("is terminal once done", () => {
		const done: SignInState = { step: "done" };
		expect(signInReducer(done, { type: "SUBMIT_PASSWORD" })).toBe(done);
	});
});
