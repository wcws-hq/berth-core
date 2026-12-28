import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { GitProviderDialog } from "./GitProviderDialog";

/** The dialog opens on the GitHub App choice; these tests are about the token form. */
async function open(handlers: Record<string, (input: unknown) => unknown>) {
	const onOpenChange = vi.fn();
	const onCreated = vi.fn();
	const api = renderWithApi(
		<GitProviderDialog open onOpenChange={onOpenChange} onCreated={onCreated} />,
		{ "githubApp.list": () => ({ items: [] }), ...handlers },
		["gitProvider:create"],
	);
	await userEvent.setup().click(screen.getByRole("radio", { name: /Access token/ }));
	return { ...api, onOpenChange, onCreated };
}

async function chooseKind(user: ReturnType<typeof userEvent.setup>, label: string) {
	await user.click(screen.getAllByRole("combobox")[0] as HTMLElement);
	await user.click(await screen.findByRole("option", { name: new RegExp(label) }));
}

describe("GitProviderDialog", () => {
	it("treats the GitHub server address as optional and validates before calling the API", async () => {
		const user = userEvent.setup();
		const { callsTo } = await open({});
		expect(screen.getByText(/Only for self-hosted servers/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Validate and connect" }));
		expect(await screen.findByText("Give the provider a name.")).toBeTruthy();
		expect(screen.getByText("Enter the personal access token.")).toBeTruthy();
		expect(callsTo("gitProvider.create")).toHaveLength(0);
	});

	it("requires a server address for Gitea", async () => {
		const user = userEvent.setup();
		await open({});
		await chooseKind(user, "Gitea");
		await user.type(screen.getByLabelText(/^Name/), "Internal Gitea");
		await user.type(screen.getByLabelText(/Access token/, { selector: "input" }), "tok");
		await user.click(screen.getByRole("button", { name: "Validate and connect" }));
		expect(await screen.findByText(/needs the address of your server/)).toBeTruthy();
	});

	it("requires the account username for Bitbucket and hides the server field", async () => {
		const user = userEvent.setup();
		await open({});
		await chooseKind(user, "Bitbucket");
		expect(screen.queryByLabelText(/Server address/)).toBeNull();
		await user.type(screen.getByLabelText(/^Name/), "Bitbucket cloud");
		await user.type(screen.getByLabelText(/App password/), "app-pass");
		await user.click(screen.getByRole("button", { name: "Validate and connect" }));
		expect(await screen.findByText(/needs the account username/)).toBeTruthy();
	});

	it("shows the provider's refusal inline and keeps the form open", async () => {
		const user = userEvent.setup();
		const { onCreated } = await open({
			"gitProvider.create": () => {
				throw new Error("GitHub rejected the token (HTTP 401).");
			},
		});
		await user.type(screen.getByLabelText(/^Name/), "Acme GitHub");
		await user.type(screen.getByLabelText(/Personal access token/), "ghp_bad");
		await user.click(screen.getByRole("button", { name: "Validate and connect" }));
		const alert = await screen.findByRole("alert");
		expect(within(alert).getByText(/rejected the token/)).toBeTruthy();
		expect(screen.queryByText("Provider connected")).toBeNull();
		expect(onCreated).not.toHaveBeenCalled();
	});

	it("reports the connected account and offers webhook setup", async () => {
		const user = userEvent.setup();
		const { onCreated, onOpenChange, callsTo } = await open({
			"gitProvider.create": () => ({
				id: "gpr_1",
				name: "Acme GitHub",
				kind: "github",
				account: "acme-ci",
			}),
			"gitProvider.list": () => ({ items: [], nextCursor: null }),
		});
		await user.type(screen.getByLabelText(/^Name/), "Acme GitHub");
		await user.type(screen.getByLabelText(/Personal access token/), "ghp_ok");
		await user.click(screen.getByRole("button", { name: "Validate and connect" }));
		expect(await screen.findByText("acme-ci")).toBeTruthy();
		expect(callsTo("gitProvider.create")[0]?.input).toEqual({
			name: "Acme GitHub",
			kind: "github",
			token: "ghp_ok",
		});
		await user.click(screen.getByRole("button", { name: "Set up webhook" }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("gpr_1"));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
