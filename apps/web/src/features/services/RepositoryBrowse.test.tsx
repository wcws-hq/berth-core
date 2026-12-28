import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ComposeSourceForm } from "../compose/ComposeSourceForm";
import { type ComposeDraft, EMPTY_DRAFT } from "../compose/compose-model";
import { EditorProvider, IssuesProvider } from "./form-kit";
import { groupIssues } from "./issues";
import { SourceSection } from "./sections/SourceSection";
import { defaultSpecForm, type SpecForm } from "./spec-form";

const PERMISSIONS = ["gitProvider:read", "environment:read"];

const env = {
	environmentId: "env_1",
	nodes: { options: [], loading: false, error: null, available: true },
	readOnly: false,
	canCreateSecret: true,
	serviceName: "storefront-api",
};

const provider = (id: string, kind: string) => ({
	id,
	name: `${kind} provider`,
	kind,
	baseUrl: null,
	authMode: "token",
	appName: null,
});

const repo = (fullName: string, over: Record<string, unknown> = {}) => ({
	fullName,
	cloneUrl: `https://github.com/${fullName}.git`,
	defaultBranch: "trunk",
	private: false,
	...over,
});

function api(handlers: Record<string, (input: unknown) => unknown> = {}) {
	return {
		"gitProvider.list": () => ({
			items: [provider("gpr_gh", "github"), provider("gpr_generic", "generic")],
			nextCursor: null,
		}),
		"gitProvider.repositories": () => ({
			items: [repo("acme/web", { private: true }), repo("acme/api")],
			nextCursor: null,
		}),
		"gitProvider.branches": () => ({
			items: [
				{ name: "main", protected: true },
				{ name: "dev", protected: false },
			],
			nextCursor: null,
		}),
		"environment.list": () => ({ items: [], nextCursor: null }),
		...handlers,
	};
}

function Service({ initial }: { initial: Partial<SpecForm> }) {
	const [form, setForm] = useState<SpecForm>({
		...defaultSpecForm("nod_dev"),
		sourceType: "git",
		...initial,
	});
	return (
		<IssuesProvider value={groupIssues([])}>
			<EditorProvider value={env}>
				<SourceSection form={form} onChange={setForm} />
			</EditorProvider>
		</IssuesProvider>
	);
}

function Compose({ initial }: { initial: Partial<ComposeDraft> }) {
	const [draft, setDraft] = useState<ComposeDraft>({
		...EMPTY_DRAFT,
		sourceKind: "git",
		...initial,
	});
	return (
		<ComposeSourceForm
			projectId="prj_1"
			value={draft}
			errors={{}}
			disabled={false}
			onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
		/>
	);
}

const urlField = () => screen.getByLabelText(/Repository URL/) as HTMLInputElement;
const refField = () => screen.getByLabelText(/Branch, tag or commit/) as HTMLInputElement;
const branchesButton = () =>
	screen.getByRole<HTMLButtonElement>("button", { name: "Browse branches" });
const cursorOf = (input: unknown): unknown =>
	typeof input === "object" && input !== null && "cursor" in input ? input.cursor : undefined;

/** Lets the provider list answer so a "hidden" assertion is about loaded data, not a pending query. */
async function providersLoaded(callsTo: (path: string) => unknown[]) {
	await waitFor(() => expect(callsTo("gitProvider.list").length).toBeGreaterThan(0));
	await act(async () => {});
}

describe("Browse repositories in the service form", () => {
	it("fills the URL and the default branch from the chosen repository and closes", async () => {
		const user = userEvent.setup();
		renderWithApi(<Service initial={{ gitProviderId: "gpr_gh" }} />, api(), PERMISSIONS);
		const trigger = await screen.findByRole("button", { name: "Browse repositories" });
		await user.click(trigger);
		expect(await screen.findByRole("dialog", { name: "Choose a repository" })).toBeTruthy();
		expect(await screen.findByText("Private")).toBeTruthy();
		expect(screen.getAllByText("trunk").length).toBe(2);
		await user.click(await screen.findByRole("button", { name: /acme\/web/ }));
		expect(urlField().value).toBe("https://github.com/acme/web.git");
		expect(refField().value).toBe("trunk");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(trigger));
	});

	it("falls back to main when the repository reports no default branch", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh", ref: "old" }} />,
			api({
				"gitProvider.repositories": () => ({
					items: [repo("acme/bare", { defaultBranch: null })],
					nextCursor: null,
				}),
			}),
			PERMISSIONS,
		);
		await user.click(await screen.findByRole("button", { name: "Browse repositories" }));
		await user.click(await screen.findByRole("button", { name: /acme\/bare/ }));
		expect(refField().value).toBe("main");
	});

	it("is hidden without a provider and for generic providers", async () => {
		const none = renderWithApi(<Service initial={{ gitProviderId: "" }} />, api(), PERMISSIONS);
		await providersLoaded(none.callsTo);
		expect(screen.queryByRole("button", { name: "Browse repositories" })).toBeNull();
		none.unmount();
		const generic = renderWithApi(
			<Service initial={{ gitProviderId: "gpr_generic" }} />,
			api(),
			PERMISSIONS,
		);
		await providersLoaded(generic.callsTo);
		expect(screen.queryByRole("button", { name: "Browse repositories" })).toBeNull();
		expect(branchesButton().disabled).toBe(true);
	});

	it("filters loaded repositories and loads more on request", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh" }} />,
			api({
				"gitProvider.repositories": (input) =>
					cursorOf(input)
						? { items: [repo("acme/docs")], nextCursor: null }
						: { items: [repo("acme/web"), repo("acme/api")], nextCursor: "c2" },
			}),
			PERMISSIONS,
		);
		await user.click(await screen.findByRole("button", { name: "Browse repositories" }));
		await screen.findByRole("button", { name: /acme\/web/ });
		await user.type(screen.getByLabelText("Filter loaded repositories"), "api");
		expect(screen.queryByRole("button", { name: /acme\/web/ })).toBeNull();
		expect(screen.getByRole("button", { name: /acme\/api/ })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Load more" }));
		await user.clear(screen.getByLabelText("Filter loaded repositories"));
		expect(await screen.findByRole("button", { name: /acme\/docs/ })).toBeTruthy();
		expect(callsTo("gitProvider.repositories")).toHaveLength(2);
	});

	it("explains an empty list and shows the API error", async () => {
		const user = userEvent.setup();
		const empty = renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh" }} />,
			api({ "gitProvider.repositories": () => ({ items: [], nextCursor: null }) }),
			PERMISSIONS,
		);
		await user.click(await screen.findByRole("button", { name: "Browse repositories" }));
		expect(
			await screen.findByText(
				"No repositories visible. For a GitHub App, check which repositories the app was installed on.",
			),
		).toBeTruthy();
		empty.unmount();
		renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh" }} />,
			api({
				"gitProvider.repositories": () => {
					throw new Error("GitHub rejected the token (HTTP 401).");
				},
			}),
			PERMISSIONS,
		);
		await user.click(await screen.findByRole("button", { name: "Browse repositories" }));
		expect(await screen.findByText("Could not list repositories")).toBeTruthy();
	});

	it("keeps the URL editable by hand", async () => {
		const user = userEvent.setup();
		renderWithApi(<Service initial={{ gitProviderId: "gpr_gh" }} />, api(), PERMISSIONS);
		await user.type(urlField(), "https://github.com/me/mine.git");
		expect(urlField().value).toBe("https://github.com/me/mine.git");
	});
});

describe("Browse branches in the service form", () => {
	it("is disabled until the provider can list and the URL has an owner and name", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh", repoUrl: "" }} />,
			api(),
			PERMISSIONS,
		);
		await providersLoaded(callsTo);
		expect(branchesButton().disabled).toBe(true);
		await user.type(urlField(), "https://github.com/acme");
		expect(branchesButton().disabled).toBe(true);
		await user.type(urlField(), "/web.git");
		await waitFor(() => expect(branchesButton().disabled).toBe(false));
	});

	it("is disabled without a provider even for a valid URL", async () => {
		const { callsTo } = renderWithApi(
			<Service initial={{ gitProviderId: "", repoUrl: "https://github.com/acme/web.git" }} />,
			api(),
			PERMISSIONS,
		);
		await providersLoaded(callsTo);
		expect(branchesButton().disabled).toBe(true);
	});

	it.each([
		["https://github.com/acme/web.git", "acme/web"],
		["https://github.com/acme/web", "acme/web"],
		["https://gitlab.example.com/group/sub/app.git/", "group/sub/app"],
	])("asks for the branches of %s as %s and fills the field on pick", async (repoUrl, path) => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh", repoUrl, ref: "old" }} />,
			api(),
			PERMISSIONS,
		);
		await waitFor(() => expect(branchesButton().disabled).toBe(false));
		await user.click(branchesButton());
		expect(await screen.findByRole("dialog", { name: "Choose a branch" })).toBeTruthy();
		expect(await screen.findByText("Protected")).toBeTruthy();
		expect(callsTo("gitProvider.branches")[0]?.input).toMatchObject({
			id: "gpr_gh",
			repository: path,
		});
		await user.click(screen.getByRole("button", { name: /dev/ }));
		expect(refField().value).toBe("dev");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(branchesButton()));
	});

	it("loads more branches", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh", repoUrl: "https://github.com/acme/web.git" }} />,
			api({
				"gitProvider.branches": (input) =>
					cursorOf(input)
						? { items: [{ name: "release", protected: false }], nextCursor: null }
						: { items: [{ name: "main", protected: false }], nextCursor: "c2" },
			}),
			PERMISSIONS,
		);
		await waitFor(() => expect(branchesButton().disabled).toBe(false));
		await user.click(branchesButton());
		await user.click(await screen.findByRole("button", { name: "Load more" }));
		expect(await screen.findByRole("button", { name: /release/ })).toBeTruthy();
	});

	it("shows the API error", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<Service initial={{ gitProviderId: "gpr_gh", repoUrl: "https://github.com/acme/web.git" }} />,
			api({
				"gitProvider.branches": () => {
					throw new Error("Repository not found");
				},
			}),
			PERMISSIONS,
		);
		await waitFor(() => expect(branchesButton().disabled).toBe(false));
		await user.click(branchesButton());
		expect(await screen.findByText("Could not list branches")).toBeTruthy();
	});
});

describe("Browse pickers in the compose form", () => {
	it("fills the URL and branch from a repository and the branch from a branch", async () => {
		const user = userEvent.setup();
		renderWithApi(<Compose initial={{ gitProviderId: "gpr_gh" }} />, api(), PERMISSIONS);
		await user.click(await screen.findByRole("button", { name: "Browse repositories" }));
		await user.click(await screen.findByRole("button", { name: /acme\/api/ }));
		expect(urlField().value).toBe("https://github.com/acme/api.git");
		expect(refField().value).toBe("trunk");
		await waitFor(() => expect(branchesButton().disabled).toBe(false));
		await user.click(branchesButton());
		await user.click(await screen.findByRole("button", { name: /dev/ }));
		expect(refField().value).toBe("dev");
	});

	it("hides repository browsing without a provider or for a generic one", async () => {
		const none = renderWithApi(<Compose initial={{ gitProviderId: "" }} />, api(), PERMISSIONS);
		await providersLoaded(none.callsTo);
		expect(screen.queryByRole("button", { name: "Browse repositories" })).toBeNull();
		none.unmount();
		const generic = renderWithApi(
			<Compose initial={{ gitProviderId: "gpr_generic" }} />,
			api(),
			PERMISSIONS,
		);
		await providersLoaded(generic.callsTo);
		expect(screen.queryByRole("button", { name: "Browse repositories" })).toBeNull();
		expect(branchesButton().disabled).toBe(true);
	});
});
