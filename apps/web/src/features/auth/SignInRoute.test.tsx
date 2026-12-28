import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { BUILT_IN_BRANDING } from "../branding/branding-model";

vi.mock("@/auth/client", () => ({
	authClient: {
		signIn: { email: vi.fn(), passkey: vi.fn() },
		twoFactor: { verifyTotp: vi.fn(), verifyBackupCode: vi.fn() },
	},
}));

import { SignInRoute } from "./SignInRoute";

const branding = () => BUILT_IN_BRANDING;
const providers = (items: { id: string; name: string }[]) => () => ({ providers: items });

describe("SignInRoute single sign-on wiring", () => {
	it("draws one start link per enabled provider, in the order the API gives them", async () => {
		renderWithApi(
			<SignInRoute />,
			{
				"branding.get": branding,
				"sso.providers": providers([
					{ id: "sso_a", name: "Halloran Supply" },
					{ id: "sso_b", name: "Contractors" },
				]),
			},
			[],
			"/sign-in?next=%2Fprojects",
		);
		const first = await screen.findByRole("link", { name: "Continue with Halloran Supply" });
		const second = screen.getByRole("link", { name: "Continue with Contractors" });
		expect(first.getAttribute("href")).toBe("/api/auth/sso/start?provider=sso_a&next=%2Fprojects");
		expect(second.getAttribute("href")).toBe("/api/auth/sso/start?provider=sso_b&next=%2Fprojects");
		expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("draws no single sign-on controls when no provider is enabled", async () => {
		renderWithApi(<SignInRoute />, { "branding.get": branding, "sso.providers": providers([]) });
		expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: /Continue with/ })).toBeNull();
		expect(screen.queryByText("Single sign-on")).toBeNull();
	});

	it("keeps the password form when the provider list cannot be loaded", async () => {
		renderWithApi(<SignInRoute />, {
			"branding.get": branding,
			"sso.providers": () => {
				throw new Error("down");
			},
		});
		expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: /Continue with/ })).toBeNull();
	});

	it("explains a refused sign-in from the sso_error code, and unknown codes generically", async () => {
		const first = renderWithApi(
			<SignInRoute />,
			{ "branding.get": branding, "sso.providers": providers([]) },
			[],
			"/sign-in?sso_error=domain",
		);
		expect(
			await screen.findByText(
				"Your email address is not on the list of domains allowed for this sign-in.",
			),
		).toBeTruthy();
		first.unmount();

		renderWithApi(
			<SignInRoute />,
			{ "branding.get": branding, "sso.providers": providers([]) },
			[],
			"/sign-in?sso_error=something_new",
		);
		expect(await screen.findByText(/Single sign-on failed/)).toBeTruthy();
	});

	it("asks for the providers that accept the typed email once the person leaves the field", async () => {
		const view = renderWithApi(<SignInRoute />, {
			"branding.get": branding,
			"sso.providers": (input) =>
				input
					? {
							providers: [
								{ id: "sso_own", name: "Own IdP" },
								{ id: "sso_tenant", name: "Tenant IdP" },
							],
						}
					: { providers: [{ id: "sso_own", name: "Own IdP" }] },
		});
		expect(await screen.findByRole("link", { name: "Continue with Own IdP" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Continue with Tenant IdP" })).toBeNull();
		expect(view.callsTo("sso.providers").map((c) => c.input)).toEqual([undefined]);

		const user = userEvent.setup();
		await user.type(screen.getByLabelText("Email"), "pat@tenant-corp.example");
		await user.tab();
		expect(await screen.findByRole("link", { name: "Continue with Tenant IdP" })).toBeTruthy();
		expect(view.callsTo("sso.providers").at(-1)?.input).toEqual({
			email: "pat@tenant-corp.example",
		});
	});
});
