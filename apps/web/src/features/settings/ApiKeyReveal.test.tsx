import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { ApiKeyReveal } from "./ApiKeyReveal";

describe("ApiKeyReveal", () => {
	it("shows the key once and only lets the user finish after acknowledging", async () => {
		const onDone = vi.fn();
		const user = userEvent.setup();
		const { unmount } = render(
			<TooltipProvider>
				<ApiKeyReveal name="ci" value="wcws_secretvalue123" onDone={onDone} />
			</TooltipProvider>,
		);

		expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe(
			"wcws_secretvalue123",
		);
		const done = screen.getByRole("button", { name: "Done" }) as HTMLButtonElement;
		expect(done.disabled).toBe(true);

		await user.click(screen.getByRole("checkbox"));
		expect(done.disabled).toBe(false);
		await user.click(done);
		expect(onDone).toHaveBeenCalledOnce();

		unmount();
		expect(screen.queryByDisplayValue("wcws_secretvalue123")).toBeNull();
	});
});
