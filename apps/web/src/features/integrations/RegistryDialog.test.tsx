import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { RegistryDialog } from "./RegistryDialog";

const PERMS = ["registry:read", "registry:create", "registry:update", "settings:read"] as const;
const policy = (allowLocalRegistries: boolean) => () => ({ allowLocalRegistries });

function open(
	handlers: Record<string, (input: unknown) => unknown>,
	registry?: {
		id: string;
		name: string;
		host: string;
		username: string;
	},
) {
	const onOpenChange = vi.fn();
	const api = renderWithApi(
		<RegistryDialog open onOpenChange={onOpenChange} {...(registry ? { registry } : {})} />,
		handlers,
		PERMS,
	);
	return { ...api, onOpenChange };
}

describe("RegistryDialog", () => {
	it("blocks an empty submit and shows what is missing", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({ "settings.get": policy(false) });
		await user.click(screen.getByRole("button", { name: "Add registry" }));
		expect(await screen.findByText("Give the registry a name.")).toBeTruthy();
		expect(screen.getByText("Enter the registry host.")).toBeTruthy();
		expect(screen.getByText("Enter the password or token.")).toBeTruthy();
		expect(callsTo("registry.create")).toHaveLength(0);
	});

	it("explains a loopback host against the organization policy", async () => {
		const user = userEvent.setup();
		open({ "settings.get": policy(false) });
		await user.type(screen.getByLabelText(/^Host/), "localhost:5001");
		expect(await screen.findByText(/does not allow those/)).toBeTruthy();
	});

	it("says a loopback host is fine when the policy allows it", async () => {
		const user = userEvent.setup();
		open({ "settings.get": policy(true) });
		await user.type(screen.getByLabelText(/^Host/), "localhost:5001");
		expect(await screen.findByText(/can be tested/)).toBeTruthy();
	});

	it("tests raw credentials before saving and shows the result", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({
			"settings.get": policy(true),
			"registry.test": () => ({
				ok: false,
				status: 401,
				message: "The registry rejected the credentials.",
			}),
		});
		await user.type(screen.getByLabelText(/^Host/), "ghcr.io");
		await user.type(screen.getByLabelText(/^Username/), "deploy-bot");
		await user.type(screen.getByLabelText(/^Password or token/), "pat_secret");
		await user.click(screen.getByRole("button", { name: "Test connection" }));
		expect(await screen.findByText("The registry rejected the credentials.")).toBeTruthy();
		expect(callsTo("registry.test")[0]?.input).toEqual({
			host: "ghcr.io",
			username: "deploy-bot",
			password: "pat_secret",
		});
	});

	it("creates the registry with a normalized host and closes", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpenChange } = open({
			"settings.get": policy(true),
			"registry.create": (input) => ({ ...(input as object), id: "reg_1", host: "ghcr.io" }),
		});
		await user.type(screen.getByLabelText(/^Name/), "GitHub packages");
		await user.type(screen.getByLabelText(/^Host/), " GHCR.io ");
		await user.type(screen.getByLabelText(/^Username/), "deploy-bot");
		await user.type(screen.getByLabelText(/^Password or token/), "pat_secret");
		await user.click(screen.getByRole("button", { name: "Add registry" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(callsTo("registry.create")[0]?.input).toEqual({
			name: "GitHub packages",
			host: "ghcr.io",
			username: "deploy-bot",
			password: "pat_secret",
		});
	});

	it("edits by sending only what changed and never the stored password", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpenChange } = open(
			{
				"settings.get": policy(true),
				"registry.update": (input) => ({ ...(input as object), host: "ghcr.io" }),
			},
			{ id: "reg_1", name: "GitHub packages", host: "ghcr.io", username: "deploy-bot" },
		);
		const name = screen.getByLabelText(/^Name/);
		await user.clear(name);
		await user.type(name, "GHCR");
		await user.click(screen.getByRole("button", { name: "Save changes" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(callsTo("registry.update")[0]?.input).toEqual({ id: "reg_1", name: "GHCR" });
	});
});
