import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ChangePasswordDialog } from "./ChangePasswordDialog";

const apps = [
	{ id: "svc_a", name: "storefront", projectId: "prj_1" },
	{ id: "svc_b", name: "worker", projectId: "prj_1" },
];

const dialog = (
	<ChangePasswordDialog databaseId="svc_db" databaseName="orders" open onOpenChange={() => {}} />
);

describe("ChangePasswordDialog", () => {
	it("says that linked apps pick the new value at their next deploy, and lists them", async () => {
		renderWithApi(dialog, { "database.linkedApps": () => apps }, ["service:read"]);
		expect(
			await screen.findByText(/Linked apps pick the new value at their next deploy/),
		).toBeTruthy();
		expect(await screen.findByText("storefront")).toBeTruthy();
		expect(screen.getByText("2 linked apps")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Change password" })).toBeTruthy();
		// Redeploying is offered after the change, not before.
		expect(screen.queryByRole("button", { name: "Redeploy linked apps" })).toBeNull();
	});

	it("changes the password, then redeploys each linked app on request", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			dialog,
			{
				"database.linkedApps": () => apps,
				"database.rotatePassword": () => ({
					engine: "postgres",
					secretNames: ["orders-password"],
					redeploy: { state: "not_needed" },
				}),
				"service.deploy": (input) => ({
					deploymentId: "dep_1",
					revisionId: "rev_1",
					revision: 1,
					status: "queued",
					deduped: false,
					input,
				}),
			},
			["service:read", "secret:update", "service:update", "service:deploy"],
		);
		await screen.findByText("storefront");
		await user.click(screen.getByRole("button", { name: "Change password" }));
		expect(await screen.findByText("Password changed")).toBeTruthy();
		expect(callsTo("database.rotatePassword")[0]?.input).toEqual({ id: "svc_db" });
		expect(screen.getByText(/does not need a restart/)).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Redeploy linked apps" }));
		await waitFor(() => expect(callsTo("service.deploy")).toHaveLength(2));
		expect(callsTo("service.deploy").map((c) => c.input)).toEqual([
			{ id: "svc_a" },
			{ id: "svc_b" },
		]);
	});

	it("explains a restart for engines that keep the password in the container environment", async () => {
		const user = userEvent.setup();
		renderWithApi(
			dialog,
			{
				"database.linkedApps": () => [],
				"database.rotatePassword": () => ({
					engine: "mysql",
					secretNames: ["a", "b"],
					redeploy: { state: "queued", deploymentId: "dep_9" },
				}),
			},
			["service:read", "secret:update", "service:update"],
		);
		await user.click(await screen.findByRole("button", { name: "Change password" }));
		expect(await screen.findByText(/database is restarting/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Redeploy linked apps" })).toBeNull();
	});

	it("shows the refusal and keeps the dialog on the confirmation when the database says no", async () => {
		const user = userEvent.setup();
		renderWithApi(
			dialog,
			{
				"database.linkedApps": () => [],
				"database.rotatePassword": () => {
					throw new Error("The database did not accept the new password, so nothing was changed.");
				},
			},
			["service:read", "secret:update", "service:update"],
		);
		await user.click(await screen.findByRole("button", { name: "Change password" }));
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByText(/nothing was changed/)).toBeTruthy();
		expect(screen.queryByText("Password changed")).toBeNull();
		expect(screen.getByRole("button", { name: "Change password" })).toBeTruthy();
	});

	it("does not offer the redeploy shortcut without service:deploy", async () => {
		const user = userEvent.setup();
		renderWithApi(
			dialog,
			{
				"database.linkedApps": () => apps,
				"database.rotatePassword": () => ({
					engine: "postgres",
					secretNames: ["orders-password"],
					redeploy: { state: "not_needed" },
				}),
			},
			["service:read", "secret:update", "service:update"],
		);
		await screen.findByText("storefront");
		await user.click(screen.getByRole("button", { name: "Change password" }));
		await screen.findByText("Password changed");
		expect(screen.queryByRole("button", { name: "Redeploy linked apps" })).toBeNull();
	});
});
