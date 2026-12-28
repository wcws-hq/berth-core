import { render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as StaleAssets from "@/app/stale-assets";
import { RouteErrorBoundary } from "./ErrorBoundary";

const reload = vi.hoisted(() => vi.fn<() => boolean>());

vi.mock("@/app/stale-assets", async (importOriginal) => {
	const actual = await importOriginal<typeof StaleAssets>();
	return { ...actual, reloadForNewVersion: reload };
});

function showFailure(error: Error) {
	const router = createMemoryRouter([
		{
			path: "/",
			loader: () => {
				throw error;
			},
			element: <div>never shown</div>,
			errorElement: <RouteErrorBoundary />,
		},
	]);
	render(<RouterProvider router={router} />);
}

const stale = new Error(
	"Failed to fetch dynamically imported module: https://app.berth.wcws.net/assets/NewDatabasePage-281L7-oB.js",
);

beforeEach(() => reload.mockReset());

describe("RouteErrorBoundary", () => {
	it("reloads once for a tab opened before an upgrade and shows a calm message meanwhile", async () => {
		reload.mockReturnValue(true);
		showFailure(stale);
		expect(await screen.findByText("Berth was updated. Loading the new version.")).toBeTruthy();
		expect(screen.queryByText("This page crashed")).toBeNull();
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("says the tab is old, not that the page crashed, when a reload just happened and cannot repeat", async () => {
		reload.mockReturnValue(false);
		showFailure(stale);
		expect(await screen.findByText("Berth was updated")).toBeTruthy();
		expect(screen.getByText(/older version/)).toBeTruthy();
		expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
	});

	it("keeps the crash screen, and never reloads, for any other error", async () => {
		showFailure(new Error("Cannot read properties of undefined"));
		expect(await screen.findByText("This page crashed")).toBeTruthy();
		expect(reload).not.toHaveBeenCalled();
	});
});
