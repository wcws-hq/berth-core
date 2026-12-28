import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { NewButton, NewChooserProvider } from "./NewChooser";
import { RepoStep } from "./RepoStep";

const provider = {
	id: "gpr_1",
	name: "My GitHub",
	kind: "github",
	baseUrl: null,
	username: null,
	authMode: "app",
	appName: "berth",
	createdAt: "2026-03-01T00:00:00.000Z",
	updatedAt: "2026-03-01T00:00:00.000Z",
};

const repo = (fullName: string, over: Record<string, unknown> = {}) => ({
	fullName,
	cloneUrl: `https://github.com/${fullName}.git`,
	defaultBranch: "main",
	private: false,
	...over,
});

describe("RepoStep", () => {
	it("leads to connecting GitHub when no provider is connected", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<RepoStep onPick={() => undefined} />,
			{ "gitProvider.list": () => ({ items: [], nextCursor: null }) },
			["gitProvider:read", "gitProvider:create"],
		);
		expect(await screen.findByText("Connect GitHub to see your repositories")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Connect GitHub" }));
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});

	it("tells someone without permission to ask an admin", async () => {
		renderWithApi(
			<RepoStep onPick={() => undefined} />,
			{ "gitProvider.list": () => ({ items: [], nextCursor: null }) },
			["gitProvider:read"],
		);
		expect(await screen.findByText(/Ask an organization admin/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Connect GitHub" })).toBeNull();
	});

	it("lists repositories, filters them while typing and picks one", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		renderWithApi(
			<RepoStep onPick={onPick} />,
			{
				"gitProvider.list": () => ({ items: [provider], nextCursor: null }),
				"gitProvider.repositories": () => ({
					items: [repo("acme/web", { private: true }), repo("acme/api")],
					nextCursor: null,
				}),
			},
			["gitProvider:read", "gitProvider:create"],
		);
		expect(await screen.findByRole("button", { name: /acme\/web/ })).toBeTruthy();
		await user.type(screen.getByLabelText("Filter loaded repositories"), "api");
		expect(screen.queryByRole("button", { name: /acme\/web/ })).toBeNull();
		await user.click(screen.getByRole("button", { name: /acme\/api/ }));
		expect(onPick).toHaveBeenCalledWith({
			providerId: "gpr_1",
			fullName: "acme/api",
			cloneUrl: "https://github.com/acme/api.git",
			defaultBranch: "main",
		});
	});

	it("shows an account dropdown when there is more than one provider", async () => {
		renderWithApi(
			<RepoStep onPick={() => undefined} />,
			{
				"gitProvider.list": () => ({
					items: [provider, { ...provider, id: "gpr_2", name: "Work GitHub" }],
					nextCursor: null,
				}),
				"gitProvider.repositories": () => ({ items: [repo("acme/web")], nextCursor: null }),
			},
			["gitProvider:read"],
		);
		expect(await screen.findByRole("combobox", { name: "Account" })).toBeTruthy();
	});

	it("takes the address of a public repository without any provider", async () => {
		const user = userEvent.setup();
		const onPick = vi.fn();
		renderWithApi(
			<RepoStep onPick={onPick} />,
			{ "gitProvider.list": () => ({ items: [], nextCursor: null }) },
			["gitProvider:read"],
		);
		const box = await screen.findByPlaceholderText("https://github.com/acme/shop");
		await user.type(box, "not a url");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(await screen.findByText(/Paste the address of the repository/)).toBeTruthy();
		await user.clear(box);
		await user.type(box, "https://github.com/acme/shop");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(onPick).toHaveBeenCalledWith({
			providerId: "",
			fullName: "acme/shop",
			cloneUrl: "https://github.com/acme/shop.git",
			defaultBranch: null,
		});
	});
});

describe("New chooser dialog", () => {
	it("opens from the New button with the four cards and closes when one is picked", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<NewChooserProvider>
				<NewButton />
			</NewChooserProvider>,
			{},
			["service:create", "template:deploy"],
		);
		await user.click(await screen.findByRole("button", { name: "New" }));
		const dialog = await screen.findByRole("dialog", { name: "What do you want to create?" });
		expect(within(dialog).getAllByRole("link")).toHaveLength(4);
		await user.click(within(dialog).getByRole("link", { name: /Database/ }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("hides the button from someone who can create nothing", async () => {
		renderWithApi(
			<NewChooserProvider>
				<NewButton />
			</NewChooserProvider>,
			{},
			["project:read"],
		);
		await waitFor(() => expect(screen.queryByRole("button", { name: "New" })).toBeNull());
	});

	it("falls back to a link to the New page when no chooser is mounted", async () => {
		renderWithApi(<NewButton target={{ projectId: "p", environmentId: "e" }} />, {}, [
			"service:create",
		]);
		expect((await screen.findByRole("link", { name: "New" })).getAttribute("href")).toBe(
			"/new?project=p&env=e",
		);
	});
});
