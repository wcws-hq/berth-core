import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { renderWithApi } from "../../../test/trpc-harness";
import { ResetLinkDialog, ResetLinkResult } from "./ResetLinkDialog";

const URL_WITH_TOKEN = "https://berth.example.com/reset-password#token=prs_ABC.secret";

describe("ResetLinkResult", () => {
	it("shows the account, the link and the time left, and nothing else about the token", () => {
		const now = Date.parse("2030-01-01T00:00:00.000Z");
		render(
			<TooltipProvider>
				<ResetLinkResult
					email="maren@halloran.supply"
					resetUrl={URL_WITH_TOKEN}
					expiresAt="2030-01-01T00:30:00.000Z"
					now={now}
					onDone={() => undefined}
				/>
			</TooltipProvider>,
		);
		expect(screen.getByText("maren@halloran.supply")).toBeTruthy();
		expect((screen.getByLabelText("Reset link") as HTMLInputElement).value).toBe(URL_WITH_TOKEN);
		expect(screen.getByText(/30 minutes from now/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Copy reset link" })).toBeTruthy();
		expect(screen.getByText(/shown only now and works once/)).toBeTruthy();
		expect(screen.getByText(/Two-factor authentication stays on/)).toBeTruthy();
	});

	it("calls onDone from the Done button", async () => {
		const onDone = vi.fn();
		render(
			<TooltipProvider>
				<ResetLinkResult
					email="a@b.co"
					resetUrl={URL_WITH_TOKEN}
					expiresAt="2030-01-01T00:30:00.000Z"
					onDone={onDone}
				/>
			</TooltipProvider>,
		);
		await userEvent.setup().click(screen.getByRole("button", { name: "Done" }));
		expect(onDone).toHaveBeenCalledOnce();
	});
});

describe("ResetLinkDialog", () => {
	const target = { userId: "usr_1", email: "maren@halloran.supply" };

	it("creates nothing until confirmed, then shows the link once", async () => {
		const user = userEvent.setup();
		const onOpenChange = vi.fn();
		const view = renderWithApi(<ResetLinkDialog target={target} onOpenChange={onOpenChange} />, {
			"passwordReset.create": () => ({
				userId: "usr_1",
				email: "maren@halloran.supply",
				expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
				resetUrl: URL_WITH_TOKEN,
			}),
		});
		expect(await screen.findByText("Create a reset link?")).toBeTruthy();
		expect(screen.getByText("maren@halloran.supply")).toBeTruthy();
		expect(view.callsTo("passwordReset.create")).toHaveLength(0);

		await user.click(screen.getByRole("button", { name: "Create reset link" }));
		expect(await screen.findByText("Reset link created")).toBeTruthy();
		expect(view.callsTo("passwordReset.create")[0]?.input).toEqual({ userId: "usr_1" });
		expect((screen.getByLabelText("Reset link") as HTMLInputElement).value).toBe(URL_WITH_TOKEN);

		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("shows the server's reason and stays on the confirmation when it is refused", async () => {
		const user = userEvent.setup();
		renderWithApi(<ResetLinkDialog target={target} onOpenChange={() => undefined} />, {
			"passwordReset.create": () => {
				throw new Error("Only owners can create a reset link for an owner.");
			},
		});
		await user.click(await screen.findByRole("button", { name: "Create reset link" }));
		expect((await screen.findByRole("alert")).textContent).toContain("Only owners can create");
		expect(screen.getByRole("button", { name: "Create reset link" })).toBeTruthy();
	});

	it("renders nothing while there is no target", () => {
		renderWithApi(<ResetLinkDialog target={null} onOpenChange={() => undefined} />, {});
		expect(screen.queryByText("Create a reset link?")).toBeNull();
	});
});
