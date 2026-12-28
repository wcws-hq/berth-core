import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "@/ui/toast";
import { renderWithApi } from "../../../test/trpc-harness";
import { GitProviderDialog } from "./GitProviderDialog";
import { GitProviderSheet } from "./GitProviderSheet";
import { GitProvidersPage } from "./GitProvidersPage";

type Handlers = Record<string, (input: unknown) => unknown>;

const MANIFEST = JSON.stringify({ name: "Berth example.test", public: false });
const START = {
	postUrl: "https://github.com/settings/apps/new",
	manifest: MANIFEST,
	state: "signed-state",
};

function renderDialog(handlers: Handlers = {}) {
	return renderWithApi(
		<GitProviderDialog open onOpenChange={vi.fn()} onCreated={vi.fn()} />,
		{ "githubApp.list": () => ({ items: [] }), ...handlers },
		["gitProvider:create"],
	);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("connect dialog, GitHub App choice", () => {
	it("opens on the recommended GitHub App choice and keeps the token form one click away", async () => {
		const user = userEvent.setup();
		renderDialog();
		const app = screen.getByRole("radio", { name: /GitHub App \(recommended\)/ });
		expect(app.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByRole("button", { name: "Continue to GitHub" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Validate and connect" })).toBeNull();
		expect(screen.getByText(/GitHub.com only/)).toBeTruthy();
		expect(screen.getByText(/stays on GitHub/)).toBeTruthy();

		await user.click(screen.getByRole("radio", { name: /Access token/ }));
		expect(screen.getByRole("button", { name: "Validate and connect" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Continue to GitHub" })).toBeNull();
	});

	it("posts the manifest to GitHub with a form submit carrying the state", async () => {
		const user = userEvent.setup();
		const submitted: { action: string; manifest: string; method: string }[] = [];
		vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
			this: HTMLFormElement,
		) {
			submitted.push({
				action: this.action,
				method: this.method,
				manifest: (this.elements.namedItem("manifest") as HTMLInputElement).value,
			});
		});
		const { callsTo } = renderDialog({ "githubApp.startManifest": () => START });
		await user.click(screen.getByRole("button", { name: "Continue to GitHub" }));
		await waitFor(() => expect(submitted).toHaveLength(1));
		expect(callsTo("githubApp.startManifest")[0]?.input).toEqual({});
		expect(submitted[0]).toEqual({
			action: "https://github.com/settings/apps/new?state=signed-state",
			method: "post",
			manifest: MANIFEST,
		});
	});

	it("creates the app under an organization when a login is entered", async () => {
		const user = userEvent.setup();
		vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => undefined);
		const { callsTo } = renderDialog({
			"githubApp.startManifest": () => ({
				...START,
				postUrl: "https://github.com/organizations/acme-inc/settings/apps/new",
			}),
		});
		await user.type(screen.getByLabelText(/^Organization/), " acme-inc ");
		await user.click(screen.getByRole("button", { name: "Continue to GitHub" }));
		await waitFor(() => expect(callsTo("githubApp.startManifest")).toHaveLength(1));
		expect(callsTo("githubApp.startManifest")[0]?.input).toEqual({ organization: "acme-inc" });
	});

	it("refuses an odd organization login before calling the API", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderDialog();
		await user.type(screen.getByLabelText(/^Organization/), "not a login");
		await user.click(screen.getByRole("button", { name: "Continue to GitHub" }));
		expect(await screen.findByText(/organization's login/)).toBeTruthy();
		expect(callsTo("githubApp.startManifest")).toHaveLength(0);
	});

	it("shows the API's refusal and does not leave the page", async () => {
		const user = userEvent.setup();
		const submit = vi
			.spyOn(HTMLFormElement.prototype, "submit")
			.mockImplementation(() => undefined);
		renderDialog({
			"githubApp.startManifest": () => {
				throw new Error("Too many requests. Try again in 30s.");
			},
		});
		await user.click(screen.getByRole("button", { name: "Continue to GitHub" }));
		expect((await screen.findByRole("alert")).textContent).toMatch(/Too many requests/);
		expect(submit).not.toHaveBeenCalled();
	});

	it("reuses an existing app for another account without creating a new one", async () => {
		const user = userEvent.setup();
		const assign = vi.fn();
		vi.stubGlobal("location", { ...window.location, assign });
		const { callsTo } = renderDialog({
			"githubApp.list": () => ({
				items: [
					{
						id: "gha_1",
						appId: "42",
						slug: "berth-x",
						name: "Berth x",
						htmlUrl: "",
						createdAt: "",
					},
				],
			}),
			"githubApp.installUrl": () => ({
				url: "https://github.com/apps/berth-x/installations/new?state=s",
			}),
		});
		await user.click(await screen.findByRole("button", { name: "Install on another account" }));
		await waitFor(() =>
			expect(assign).toHaveBeenCalledWith(
				"https://github.com/apps/berth-x/installations/new?state=s",
			),
		);
		expect(callsTo("githubApp.installUrl")[0]?.input).toEqual({ githubAppId: "gha_1" });
		expect(callsTo("githubApp.startManifest")).toHaveLength(0);
	});
});

describe("app providers in the list and sheet", () => {
	const row = (over: Record<string, unknown>) => ({
		id: "gpr_1",
		name: "acme",
		kind: "github",
		baseUrl: null,
		username: null,
		authMode: "token",
		appName: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...over,
	});

	it("marks app providers with an App badge", async () => {
		renderWithApi(
			<GitProvidersPage />,
			{
				"gitProvider.list": () => ({
					items: [
						row({ id: "gpr_a", name: "acme-app", authMode: "app", appName: "Berth example" }),
						row({ id: "gpr_t", name: "acme-token" }),
					],
					nextCursor: null,
				}),
			},
			["gitProvider:read", "gitProvider:create", "gitProvider:delete"],
		);
		const appRow = (await screen.findByText("acme-app")).closest("tr") as HTMLElement;
		const tokenRow = screen.getByText("acme-token").closest("tr") as HTMLElement;
		expect(appRow.textContent).toContain("App");
		expect(tokenRow.textContent).not.toMatch(/\bApp\b/);
	});

	it("tells the person the result of the GitHub redirect, then clears the address", async () => {
		const success = vi.spyOn(toast, "success").mockReturnValue(1);
		const error = vi.spyOn(toast, "error").mockReturnValue(1);
		renderWithApi(
			<GitProvidersPage />,
			{ "gitProvider.list": () => ({ items: [], nextCursor: null }) },
			["gitProvider:read"],
			"/settings/git-providers?githubApp=installed&provider=gpr_a",
		);
		await waitFor(() =>
			expect(success).toHaveBeenCalledWith("GitHub App connected", expect.anything()),
		);
		expect(error).not.toHaveBeenCalled();
	});

	it("reports a failed install with the reason", async () => {
		const error = vi.spyOn(toast, "error").mockReturnValue(1);
		renderWithApi(
			<GitProvidersPage />,
			{ "gitProvider.list": () => ({ items: [], nextCursor: null }) },
			["gitProvider:read"],
			"/settings/git-providers?githubApp=error&reason=expired",
		);
		await waitFor(() =>
			expect(error).toHaveBeenCalledWith(
				"GitHub App was not connected",
				expect.objectContaining({ description: expect.stringMatching(/expired/) }),
			),
		);
	});

	it("shows Webhooks are automatic instead of manual steps, and keeps the deliveries tab", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<GitProviderSheet
				provider={{
					id: "gpr_a",
					name: "acme-app",
					kind: "github",
					baseUrl: null,
					authMode: "app",
					appName: "Berth example",
				}}
				tab="webhook"
				onTabChange={vi.fn()}
				onClose={vi.fn()}
			/>,
			{ "webhook.deliveries": () => ({ items: [], nextCursor: null }) },
			["gitProvider:read", "gitProvider:update"],
		);
		expect(await screen.findByText("Webhooks are automatic")).toBeTruthy();
		expect(screen.getByText(/Berth example/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Reveal webhook details" })).toBeNull();
		expect(screen.getByRole("tab", { name: "Deliveries" })).toBeTruthy();
		await user.click(screen.getByRole("tab", { name: "Deliveries" }));
	});

	it("keeps the manual webhook steps for token providers", async () => {
		renderWithApi(
			<GitProviderSheet
				provider={{
					id: "gpr_t",
					name: "acme-token",
					kind: "github",
					baseUrl: null,
					authMode: "token",
					appName: null,
				}}
				tab="webhook"
				onTabChange={vi.fn()}
				onClose={vi.fn()}
			/>,
			{},
			["gitProvider:read", "gitProvider:update"],
		);
		expect(await screen.findByRole("button", { name: "Reveal webhook details" })).toBeTruthy();
		expect(screen.queryByText("Webhooks are automatic")).toBeNull();
	});
});
