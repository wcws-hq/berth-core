import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";
import { BUILT_IN_BRANDING } from "@/features/branding/branding-model";
import { renderWithApi } from "../../../test/trpc-harness";
import { NodeDangerZone } from "./NodeDangerZone";

const node = (over: Partial<{ status: string; serviceCount: number }> = {}) => ({
	id: "nod_1",
	name: "apps-1",
	status: "online",
	serviceCount: 0,
	...over,
});

function render(
	over: Partial<{ status: string; serviceCount: number }> = {},
	permissions: readonly string[] = ["node:read", "node:delete"],
) {
	return renderWithApi(
		<Routes>
			<Route path="/" element={<NodeDangerZone node={node(over)} />} />
			<Route path="/nodes" element={<p>All servers</p>} />
		</Routes>,
		{
			"branding.get": () => BUILT_IN_BRANDING,
			"node.revoke": () => ({}),
			"node.delete": () => ({ id: "nod_1" }),
		},
		permissions,
	);
}

const zone = async () => within(await screen.findByRole("region", { name: "Danger zone" }));

describe("NodeDangerZone", () => {
	it("explains that the server runs the apps, then offers Revoke and Delete", async () => {
		render();
		const section = await zone();
		expect(
			section.getByText(
				"This server runs your apps. Berth needs it to deploy, restart and watch them.",
			),
		).toBeTruthy();
		expect(section.getByRole("button", { name: "Revoke" })).toBeTruthy();
		expect(section.getByRole("button", { name: "Delete" })).toBeTruthy();
	});

	it("renders nothing for someone who cannot delete servers", async () => {
		render({}, ["node:read", "node:update"]);
		await waitFor(() => expect(screen.queryByRole("region", { name: "Danger zone" })).toBeNull());
	});

	it("switches Delete off while apps run on the server and says why", async () => {
		render({ serviceCount: 3 });
		const section = await zone();
		const del = section.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
		expect(del.disabled).toBe(true);
		const reason = "3 apps and databases still run on this server. Remove or move them first.";
		expect(section.getByText(reason)).toBeTruthy();
		expect(del.getAttribute("aria-describedby")).toBe(section.getByText(reason).id);
	});

	it("uses singular wording for one app", async () => {
		render({ serviceCount: 1 });
		const section = await zone();
		expect(
			section.getByText("1 app or database still runs on this server. Remove or move it first."),
		).toBeTruthy();
	});

	it("deletes only after the server name is typed", async () => {
		const user = userEvent.setup();
		const view = render();
		await user.click((await zone()).getByRole("button", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog");
		const confirm = within(dialog).getByRole("button", {
			name: "Delete server",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		await user.type(within(dialog).getByLabelText(/Type apps-1 to confirm/), "apps-1");
		expect(confirm.disabled).toBe(false);
		await user.click(confirm);
		await waitFor(() => expect(view.callsTo("node.delete")).toHaveLength(1));
		expect(view.callsTo("node.delete")[0]?.input).toEqual({ id: "nod_1" });
		expect(await screen.findByText("All servers")).toBeTruthy();
	});

	it("warns strongly when revoking a server that runs apps, and needs the name too", async () => {
		const user = userEvent.setup();
		const view = render({ serviceCount: 2 });
		await user.click((await zone()).getByRole("button", { name: "Revoke" }));
		const dialog = await screen.findByRole("dialog");
		const warning = within(dialog).getByRole("alert");
		expect(warning.textContent).toContain("2 apps and databases run on this server.");
		expect(warning.textContent).toContain(
			"They keep running, but Berth can no longer deploy, restart or watch them until the server is enrolled again with a new token.",
		);
		const confirm = within(dialog).getByRole("button", {
			name: "Revoke server",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		await user.type(within(dialog).getByLabelText(/Type apps-1 to confirm/), "apps-1");
		await user.click(confirm);
		await waitFor(() => expect(view.callsTo("node.revoke")).toHaveLength(1));
	});

	it("does not warn about running apps when revoking an empty server", async () => {
		const user = userEvent.setup();
		render();
		await user.click((await zone()).getByRole("button", { name: "Revoke" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByRole("alert")).toBeNull();
	});

	it("offers only Delete for a server that is already revoked", async () => {
		render({ status: "revoked" });
		const section = await zone();
		expect(section.queryByRole("button", { name: "Revoke" })).toBeNull();
		expect(section.getByRole("button", { name: "Delete" })).toBeTruthy();
	});
});
