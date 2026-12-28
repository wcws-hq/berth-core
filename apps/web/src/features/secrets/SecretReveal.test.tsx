import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { SecretReveal } from "./SecretReveal";
import { createSecretSchema, REVEAL_AUTO_HIDE_MS } from "./secret-model";

function setup(onReveal: () => Promise<string>) {
	render(
		<TooltipProvider>
			<SecretReveal name="storefront-db-url" onReveal={onReveal} />
		</TooltipProvider>,
	);
}

// ShinyText and DecryptedText probe a 2D canvas for colour parsing; jsdom has none and logs noise.
beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

describe("SecretReveal", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("does not fetch the value until the reveal button is pressed", () => {
		const onReveal = vi.fn().mockResolvedValue("hunter2");
		setup(onReveal);
		expect(onReveal).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Reveal secret" })).toBeTruthy();
	});

	it("reveals on demand, then masks the value again after 15 seconds", async () => {
		const onReveal = vi.fn().mockResolvedValue("hunter2");
		setup(onReveal);
		fireEvent.click(screen.getByRole("button", { name: "Reveal secret" }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(onReveal).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "Hide secret" })).toBeTruthy();

		act(() => {
			vi.advanceTimersByTime(REVEAL_AUTO_HIDE_MS - 1);
		});
		expect(screen.getByRole("button", { name: "Hide secret" })).toBeTruthy();
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(screen.getByRole("button", { name: "Reveal secret" })).toBeTruthy();
	});

	it("asks the server again for every reveal, so each one is audited", async () => {
		const onReveal = vi.fn().mockResolvedValue("hunter2");
		setup(onReveal);
		for (let i = 0; i < 2; i++) {
			fireEvent.click(screen.getByRole("button", { name: "Reveal secret" }));
			await act(async () => {
				await Promise.resolve();
			});
			fireEvent.click(screen.getByRole("button", { name: "Hide secret" }));
		}
		expect(onReveal).toHaveBeenCalledTimes(2);
	});

	it("shows the failure and stays masked when the reveal is refused", async () => {
		setup(vi.fn().mockRejectedValue(new Error("Rate limit reached")));
		fireEvent.click(screen.getByRole("button", { name: "Reveal secret" }));
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.getByRole("alert").textContent).toContain("Rate limit reached");
		expect(screen.getByRole("button", { name: "Reveal secret" })).toBeTruthy();
	});
});

describe("createSecretSchema", () => {
	it("accepts API-valid names and rejects spaces, empty values and oversized values", () => {
		expect(createSecretSchema.safeParse({ name: "STRIPE_KEY.live-1", value: "x" }).success).toBe(
			true,
		);
		expect(createSecretSchema.safeParse({ name: "has space", value: "x" }).success).toBe(false);
		expect(createSecretSchema.safeParse({ name: "a", value: "" }).success).toBe(false);
		expect(createSecretSchema.safeParse({ name: "a", value: "x".repeat(65_537) }).success).toBe(
			false,
		);
	});
});
