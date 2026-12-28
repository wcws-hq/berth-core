import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { UPDATE_DISMISSED_KEY, UpdateBanner } from "./UpdateBanner";

afterEach(() => {
	window.localStorage.clear();
});

const render = (
	release: { version: string; critical: boolean } | null,
	perms = ["platform:read"],
) => renderWithApi(<UpdateBanner />, { "updates.badge": () => release }, perms);

describe("update banner", () => {
	it("tells an administrator that a newer release is available and links to the update page", async () => {
		render({ version: "0.3.0", critical: false });
		expect(await screen.findByText("Berth 0.3.0 is available.")).toBeTruthy();
		const link = screen.getByRole("link", { name: "Review and update" });
		expect(link.getAttribute("href")).toBe("/settings/updates");
	});

	it("shows nothing when there is no newer release", async () => {
		const { callsTo } = render(null);
		await waitFor(() => expect(callsTo("updates.badge")).toHaveLength(1));
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("does not even ask people who cannot open the update settings", async () => {
		const { callsTo } = render({ version: "0.3.0", critical: false }, []);
		await new Promise((r) => setTimeout(r, 50));
		expect(callsTo("updates.badge")).toHaveLength(0);
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("stays hidden for a dismissed version and comes back for a newer one", async () => {
		const user = userEvent.setup();
		const first = render({ version: "0.3.0", critical: false });
		await screen.findByText("Berth 0.3.0 is available.");
		await user.click(screen.getByRole("button", { name: "Dismiss until the next version" }));
		expect(screen.queryByRole("status")).toBeNull();
		expect(window.localStorage.getItem(UPDATE_DISMISSED_KEY)).toBe("0.3.0");
		first.unmount();

		const same = render({ version: "0.3.0", critical: false });
		await waitFor(() => expect(same.callsTo("updates.badge")).toHaveLength(1));
		expect(screen.queryByRole("status")).toBeNull();
		same.unmount();

		render({ version: "0.3.1", critical: false });
		expect(await screen.findByText("Berth 0.3.1 is available.")).toBeTruthy();
	});

	it("cannot be dismissed when the update is required", async () => {
		window.localStorage.setItem(UPDATE_DISMISSED_KEY, "0.3.0");
		render({ version: "0.3.0", critical: true });
		expect(await screen.findByText("Berth 0.3.0 is a required update.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Dismiss until the next version" })).toBeNull();
	});
});
