import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ProjectPage } from "./ProjectPage";

const environment = (id: string, name: string, podSecurity = "restricted") => ({
	id,
	projectId: "prj_1",
	name,
	slug: name,
	podSecurity,
	createdAt: new Date(Date.now() - 19 * 60_000).toISOString(),
	updatedAt: new Date().toISOString(),
});

const PERMS = [
	"project:read",
	"project:update",
	"environment:read",
	"environment:update",
	"environment:create",
	"environment:delete",
	"service:read",
	"service:create",
	"node:read",
	"template:deploy",
];

function open(environments: unknown[], route = "/projects/prj_1") {
	return renderWithApi(
		<Routes>
			<Route path="/projects/:projectId" element={<ProjectPage />} />
		</Routes>,
		{
			"project.get": () => ({
				id: "prj_1",
				name: "Shop",
				slug: "shop",
				description: "",
				createdAt: "2026-03-01T00:00:00.000Z",
				updatedAt: "2026-03-01T00:00:00.000Z",
				tags: [],
			}),
			"environment.list": () => ({ items: environments, nextCursor: null }),
			"service.list": () => ({ items: [], nextCursor: null }),
			"node.list": () => ({ items: [], nextCursor: null }),
		},
		PERMS,
		route,
	);
}

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

describe("ProjectPage header", () => {
	it("shows a single environment as a quiet segmented control, not a lonely tab", async () => {
		open([environment("env_1", "production")]);
		const group = await screen.findByRole("radiogroup", { name: "Environment" });
		expect(group.querySelectorAll('[role="radio"]')).toHaveLength(1);
		expect(screen.queryByRole("tab", { name: "production" })).toBeNull();
	});

	it("switches between environments through the segmented control", async () => {
		const user = userEvent.setup();
		open([environment("env_1", "production"), environment("env_2", "staging")]);
		const staging = await screen.findByRole("radio", { name: "staging" });
		expect(screen.getByRole("radio", { name: "production" }).getAttribute("aria-checked")).toBe(
			"true",
		);
		await user.click(staging);
		expect(screen.getByRole("radio", { name: "staging" }).getAttribute("aria-checked")).toBe(
			"true",
		);
	});

	it("explains the Restricted chip in one plain sentence on focus", async () => {
		const user = userEvent.setup();
		open([environment("env_1", "production")]);
		const chip = await screen.findByRole("button", { name: "Restricted" });
		await user.tab();
		chip.focus();
		expect((await screen.findAllByText(/limited system access/))[0]).toBeTruthy();
	});

	it("labels the created time as the environment's", async () => {
		open([environment("env_1", "production")]);
		expect(await screen.findByText(/Environment created 19m ago/)).toBeTruthy();
	});

	it("replaces the bare icon buttons with labelled menus", async () => {
		const user = userEvent.setup();
		open([environment("env_1", "production")]);
		expect(await screen.findByRole("button", { name: "Manage project" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Edit environment" })).toBeNull();
		await user.click(await screen.findByRole("button", { name: "Manage environment" }));
		expect(await screen.findByRole("menuitem", { name: "Edit environment" })).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: "Clone environment" })).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: "Delete environment" })).toBeTruthy();
	});

	it("leads an empty project to the New chooser", async () => {
		open([environment("env_1", "production")]);
		expect(await screen.findByText("Nothing in production yet")).toBeTruthy();
		expect(screen.getByRole("link", { name: /New app or database/ })).toBeTruthy();
	});
});
