import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";

const session = vi.hoisted(() => ({ refetch: vi.fn() }));

vi.mock("@/auth/client", () => ({
	authClient: {
		useSession: () => ({ data: null, isPending: false, error: null, refetch: session.refetch }),
	},
}));

import { ForgotPasswordHint } from "./ForgotPasswordHint";
import { ResetPasswordPage } from "./ResetPasswordPage";

const TOKEN = "prs_ABCDEFGHIJKLMNOPQRST.secretsecretsecretsecretsecretsecretsecret";
const route = `/reset-password#token=${TOKEN}`;
const future = () => new Date(Date.now() + 20 * 60_000).toISOString();

beforeEach(() => {
	session.refetch.mockReset();
});

describe("ResetPasswordPage", () => {
	it("asks for the whole link when the fragment carries no token", async () => {
		const view = renderWithApi(<ResetPasswordPage />, {}, [], "/reset-password");
		expect(await screen.findByText("Reset link needed")).toBeTruthy();
		expect(screen.getByText(/wcws reset-password/)).toBeTruthy();
		expect(view.callsTo("passwordReset.check")).toHaveLength(0);
	});

	it("says the link does not work, with the same words for every reason", async () => {
		renderWithApi(
			<ResetPasswordPage />,
			{ "passwordReset.check": () => ({ valid: false, expiresAt: null }) },
			[],
			route,
		);
		expect(await screen.findByText("This reset link does not work")).toBeTruthy();
		expect(screen.queryByLabelText("New password")).toBeNull();
	});

	it("checks the link with a POST body so the token never lands in a URL, then shows the form", async () => {
		const view = renderWithApi(
			<ResetPasswordPage />,
			{ "passwordReset.check": () => ({ valid: true, expiresAt: future() }) },
			[],
			route,
		);
		expect(await screen.findByLabelText("New password")).toBeTruthy();
		expect(view.callsTo("passwordReset.check")[0]?.input).toEqual({ token: TOKEN });
		expect(screen.getByText(/minutes left/)).toBeTruthy();
	});

	it("validates before sending, then changes the password and points to sign in", async () => {
		const user = userEvent.setup();
		const view = renderWithApi(
			<ResetPasswordPage />,
			{
				"passwordReset.check": () => ({ valid: true, expiresAt: future() }),
				"passwordReset.redeem": () => ({ ok: true }),
			},
			[],
			route,
		);
		// A password under 12 characters cannot be submitted at all.
		await user.type(await screen.findByLabelText("New password"), "short");
		const submit = screen.getByRole("button", { name: "Set new password" }) as HTMLButtonElement;
		expect(submit.disabled).toBe(true);
		expect(view.callsTo("passwordReset.redeem")).toHaveLength(0);

		await user.clear(screen.getByLabelText("New password"));
		await user.type(screen.getByLabelText("New password"), "a brand new passphrase 42");
		await user.type(screen.getByLabelText("Confirm new password"), "a brand new passphrase 43");
		await user.click(screen.getByRole("button", { name: "Set new password" }));
		expect(await screen.findByText("The passwords do not match.")).toBeTruthy();

		await user.clear(screen.getByLabelText("Confirm new password"));
		await user.type(screen.getByLabelText("Confirm new password"), "a brand new passphrase 42");
		await user.click(screen.getByRole("button", { name: "Set new password" }));
		expect(await screen.findByText("Password changed")).toBeTruthy();
		expect(view.callsTo("passwordReset.redeem")[0]?.input).toEqual({
			token: TOKEN,
			password: "a brand new passphrase 42",
		});
		// The session of this browser ended on the server: the guards are told.
		expect(session.refetch).toHaveBeenCalled();
		expect(screen.getByRole("link", { name: "Go to sign in" }).getAttribute("href")).toBe(
			"/sign-in?reset=done",
		);
	});

	it("keeps the form and shows the server's message when the change fails", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<ResetPasswordPage />,
			{
				"passwordReset.check": () => ({ valid: true, expiresAt: future() }),
				"passwordReset.redeem": () => {
					throw new Error("Too many attempts. Try again in 30s.");
				},
			},
			[],
			route,
		);
		await user.type(await screen.findByLabelText("New password"), "a brand new passphrase 42");
		await user.type(screen.getByLabelText("Confirm new password"), "a brand new passphrase 42");
		await user.click(screen.getByRole("button", { name: "Set new password" }));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toContain("Too many attempts"),
		);
		expect(screen.getByLabelText("New password")).toBeTruthy();
		expect(screen.queryByText("Password changed")).toBeNull();
	});
});

describe("ForgotPasswordHint", () => {
	it("is collapsed, names who can help and shows the operator command", async () => {
		const user = userEvent.setup();
		renderWithApi(<ForgotPasswordHint />, {});
		const details = document.querySelector("details");
		expect(details?.open).toBe(false);
		await user.click(screen.getByText("Forgot your password?"));
		expect(details?.open).toBe(true);
		expect(
			screen.getByText(/administrator of your organization can create a reset link/),
		).toBeTruthy();
		expect(screen.getByText(/docker compose exec control-plane wcws reset-password/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy command" })).toBeTruthy();
	});
});
