import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";

const api = vi.hoisted(() => ({
	signInEmail: vi.fn(),
	signInPasskey: vi.fn(),
	verifyTotp: vi.fn(),
	verifyBackupCode: vi.fn(),
}));

vi.mock("@/auth/client", () => ({
	authClient: {
		signIn: { email: api.signInEmail, passkey: api.signInPasskey },
		twoFactor: { verifyTotp: api.verifyTotp, verifyBackupCode: api.verifyBackupCode },
	},
}));

import { SignInPage } from "./SignInPage";

function Landing() {
	const l = useLocation();
	return <p data-testid="landing">{l.pathname}</p>;
}

function renderPage(path = "/sign-in") {
	return render(
		<TooltipProvider>
			<MemoryRouter initialEntries={[path]}>
				<Routes>
					<Route path="/sign-in" element={<SignInPage />} />
					<Route path="*" element={<Landing />} />
				</Routes>
			</MemoryRouter>
		</TooltipProvider>,
	);
}

async function fillCredentials(
	user: ReturnType<typeof userEvent.setup>,
	email: string,
	password: string,
) {
	await user.type(screen.getByLabelText("Email"), email);
	await user.type(screen.getByLabelText("Password"), password);
	await user.click(screen.getByRole("button", { name: "Sign in" }));
}

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset();
});

describe("SignInPage credentials", () => {
	it("blocks submit and shows inline errors for empty fields", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.click(screen.getByRole("button", { name: "Sign in" }));
		expect(screen.getByText("Enter your email address.")).toBeTruthy();
		expect(screen.getByText("Enter your password.")).toBeTruthy();
		expect(api.signInEmail).not.toHaveBeenCalled();
	});

	it("rejects a malformed email without calling the API", async () => {
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren-at-halloran", "pw");
		expect(screen.getByText("That does not look like an email address.")).toBeTruthy();
		expect(api.signInEmail).not.toHaveBeenCalled();
	});

	it("does not show validation while the user is still typing", async () => {
		const user = userEvent.setup();
		renderPage();
		await user.type(screen.getByLabelText("Email"), "mar");
		expect(screen.queryByText("That does not look like an email address.")).toBeNull();
	});

	it("surfaces the API error and stays on the form", async () => {
		api.signInEmail.mockResolvedValue({
			data: null,
			error: {
				code: "INVALID_EMAIL_OR_PASSWORD",
				message: "Invalid email or password",
				status: 401,
			},
		});
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "wrong");
		expect((await screen.findByRole("alert")).textContent).toContain(
			"Email or password is incorrect.",
		);
		expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
	});

	it("tells the user when the control plane is unreachable", async () => {
		api.signInEmail.mockRejectedValue(new TypeError("Failed to fetch"));
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		expect((await screen.findByRole("alert")).textContent).toMatch(
			/cannot reach the control plane/i,
		);
	});

	it("shows a rate limit message for 429", async () => {
		api.signInEmail.mockResolvedValue({ data: null, error: { status: 429, message: "" } });
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		expect((await screen.findByRole("alert")).textContent).toMatch(/too many attempts/i);
	});

	it("signs in and goes to the safe next destination", async () => {
		api.signInEmail.mockResolvedValue({ data: { token: "t", user: {} }, error: null });
		const user = userEvent.setup();
		renderPage("/sign-in?next=%2Fdeployments");
		await fillCredentials(user, "maren@halloran.supply", "correct horse");
		await waitFor(() => expect(screen.getByTestId("landing").textContent).toBe("/deployments"));
		expect(api.signInEmail).toHaveBeenCalledWith({
			email: "maren@halloran.supply",
			password: "correct horse",
		});
	});

	it("toggles password visibility", async () => {
		const user = userEvent.setup();
		renderPage();
		const input = screen.getByLabelText("Password") as HTMLInputElement;
		expect(input.type).toBe("password");
		await user.click(screen.getByRole("button", { name: "Show password" }));
		expect(input.type).toBe("text");
	});

	it("supports passkey sign-in failure and success", async () => {
		Object.defineProperty(window, "PublicKeyCredential", { value: class {}, configurable: true });
		api.signInPasskey.mockResolvedValueOnce({
			data: null,
			error: { status: 400, message: "Passkey cancelled" },
		});
		const user = userEvent.setup();
		renderPage();
		await user.click(screen.getByRole("button", { name: /passkey/i }));
		expect((await screen.findByRole("alert")).textContent).toContain("Passkey cancelled");
		api.signInPasskey.mockResolvedValueOnce({ data: { session: {} }, error: null });
		await user.click(screen.getByRole("button", { name: /passkey/i }));
		await waitFor(() => expect(screen.getByTestId("landing").textContent).toBe("/"));
		Reflect.deleteProperty(window, "PublicKeyCredential");
	});
});

describe("SignInPage two-factor", () => {
	beforeEach(() => {
		api.signInEmail.mockResolvedValue({ data: { twoFactorRedirect: true }, error: null });
	});

	it("moves to the code step when the server requires two-factor", async () => {
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		expect(await screen.findByRole("heading", { name: /two-factor authentication/i })).toBeTruthy();
		expect(screen.getByLabelText("Authentication code")).toBeTruthy();
	});

	it("auto-submits at six digits and signs in", async () => {
		api.verifyTotp.mockResolvedValue({ data: { token: "t" }, error: null });
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		await user.type(await screen.findByLabelText("Authentication code"), "123456");
		await waitFor(() => expect(screen.getByTestId("landing").textContent).toBe("/"));
		expect(api.verifyTotp).toHaveBeenCalledWith({ code: "123456", trustDevice: false });
	});

	it("keeps only digits in the authenticator field", async () => {
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		const input = (await screen.findByLabelText("Authentication code")) as HTMLInputElement;
		await user.type(input, "12ab3");
		expect(input.value).toBe("123");
		expect(api.verifyTotp).not.toHaveBeenCalled();
	});

	it("shows the API message for a wrong code and lets the user retry", async () => {
		api.verifyTotp.mockResolvedValueOnce({
			data: null,
			error: { code: "INVALID_CODE", message: "Invalid code", status: 401 },
		});
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		await user.type(await screen.findByLabelText("Authentication code"), "000000");
		expect((await screen.findByRole("alert")).textContent).toMatch(/code is not valid/i);
		expect(screen.getByRole("heading", { name: /two-factor authentication/i })).toBeTruthy();
	});

	it("verifies with a recovery code and passes trustDevice", async () => {
		api.verifyBackupCode.mockResolvedValue({ data: { token: "t" }, error: null });
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		await user.click(await screen.findByRole("button", { name: /use a recovery code instead/i }));
		expect(await screen.findByRole("heading", { name: /use a recovery code/i })).toBeTruthy();
		await user.type(screen.getByLabelText("Recovery code"), "kx3f9-82hd1");
		await user.click(screen.getByRole("checkbox", { name: /trust this device/i }));
		await user.click(screen.getByRole("button", { name: "Verify" }));
		await waitFor(() => expect(screen.getByTestId("landing").textContent).toBe("/"));
		expect(api.verifyBackupCode).toHaveBeenCalledWith({ code: "kx3f9-82hd1", trustDevice: true });
		expect(api.verifyTotp).not.toHaveBeenCalled();
	});

	it("rejects a too-short recovery code before calling the API", async () => {
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		await user.click(await screen.findByRole("button", { name: /use a recovery code instead/i }));
		await user.type(screen.getByLabelText("Recovery code"), "abc");
		await user.click(screen.getByRole("button", { name: "Verify" }));
		expect(screen.getByText("Recovery codes are at least 8 characters.")).toBeTruthy();
		expect(api.verifyBackupCode).not.toHaveBeenCalled();
	});

	it("can go back to the credentials form", async () => {
		const user = userEvent.setup();
		renderPage();
		await fillCredentials(user, "maren@halloran.supply", "pw");
		await user.click(await screen.findByRole("button", { name: /use a different account/i }));
		expect(await screen.findByLabelText("Email")).toBeTruthy();
	});
});
