import { screen } from "@testing-library/react";
import type * as ReactRouter from "react-router";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { Topbar } from "./Topbar";

// Organization and account menus have their own queries and session; the top bar's own content is what matters here.
vi.mock("./OrgSwitcher", () => ({ OrgSwitcher: () => <span>Acme</span> }));
vi.mock("./UserMenu", () => ({ UserMenu: () => <span>Account</span> }));
// Breadcrumbs read the matched route handles, which need a data router; there are none to show here.
vi.mock("react-router", async (importOriginal) => ({
	...(await importOriginal<typeof ReactRouter>()),
	useMatches: () => [],
}));

describe("Topbar", () => {
	it("has no New button, even for someone who can create things", async () => {
		renderWithApi(<Topbar onOpenNav={() => undefined} onOpenPalette={() => undefined} />, {}, [
			"service:create",
			"template:deploy",
		]);
		expect(await screen.findByRole("button", { name: "Open command palette" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^New/ })).toBeNull();
		expect(screen.queryByRole("link", { name: /^New/ })).toBeNull();
	});

	it("keeps navigation and search", async () => {
		renderWithApi(<Topbar onOpenNav={() => undefined} onOpenPalette={() => undefined} />, {});
		expect(await screen.findByRole("button", { name: "Open navigation" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
	});
});
