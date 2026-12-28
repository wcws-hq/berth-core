import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { dismissalKey } from "./checklist-model";
import { GettingStartedChecklist } from "./GettingStartedChecklist";

const ALL_READ = ["service:read", "project:read", "backup:read", "notification:read"];

const overview = (nodes: number, running: number, total = running) => ({
	nodes: { total: nodes, online: nodes, offline: 0, pending: 0, revoked: 0 },
	services: { total, running },
});

const page = (items: unknown[]) => ({ items, nextCursor: null });

const FRESH = {
	"metrics.overview": () => overview(0, 0),
	"project.list": () => page([]),
	"service.list": () => page([]),
	"backup.destination.list": () => page([]),
	"notification.channel.list": () => page([]),
};

const CONFIGURED = {
	"metrics.overview": () => overview(1, 1),
	"project.list": () => page([{ id: "prj_7" }]),
	"service.list": () => page([{ id: "svc_1", projectId: "prj_7", domains: ["app.example.com"] }]),
	"backup.destination.list": () => page([{ id: "dst_1" }]),
	"notification.channel.list": () => page([{ id: "chn_1" }]),
};

beforeEach(() => window.localStorage.clear());

describe("GettingStartedChecklist", () => {
	it("lists every step as open on a fresh installation and links to the screen and guide", async () => {
		renderWithApi(<GettingStartedChecklist variant="overview" />, FRESH, ALL_READ);
		expect(await screen.findByRole("heading", { name: "Getting started" })).toBeTruthy();
		expect(screen.getAllByRole("listitem")).toHaveLength(6);
		expect(screen.getByText(/0 of 6/)).toBeTruthy();

		const server = screen.getByText("Connect a server").closest("li") as HTMLElement;
		expect(within(server).getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/nodes");
		expect(
			within(server)
				.getByRole("link", { name: /Read the guide/ })
				.getAttribute("href"),
		).toBe("/help/getting-started/connect-your-first-server");
	});

	it("ticks steps from real data and hides the checklist once everything is done", async () => {
		const { container } = renderWithApi(
			<GettingStartedChecklist variant="overview" />,
			CONFIGURED,
			ALL_READ,
		);
		await waitFor(() => expect(container.querySelector("[aria-busy]")).toBeNull());
		// the overview variant has nothing left to show
		expect(screen.queryByRole("heading", { name: /Getting started|Everything/ })).toBeNull();
	});

	it("shows a finished checklist on the help page", async () => {
		renderWithApi(<GettingStartedChecklist variant="help" />, CONFIGURED, ALL_READ);
		expect(await screen.findByRole("heading", { name: "Everything is set up" })).toBeTruthy();
		expect(screen.getByText(/6 of 6/)).toBeTruthy();
	});

	it("marks the first open step and keeps done steps without an Open link", async () => {
		renderWithApi(
			<GettingStartedChecklist variant="overview" />,
			{
				...FRESH,
				"metrics.overview": () => overview(1, 0),
				"project.list": () => page([{ id: "prj_7" }]),
			},
			ALL_READ,
		);
		await screen.findByRole("heading", { name: "Getting started" });
		const done = screen.getByText("Connect a server").closest("li") as HTMLElement;
		expect(within(done).queryByRole("link", { name: "Open" })).toBeNull();
		expect(within(done).getByText("(done)")).toBeTruthy();
		const deploy = screen.getByText("Deploy your first app").closest("li") as HTMLElement;
		expect(within(deploy).getByRole("link", { name: "Open" }).getAttribute("href")).toBe(
			"/projects/prj_7/services/new",
		);
	});

	it("only shows steps the caller can read", async () => {
		renderWithApi(<GettingStartedChecklist variant="overview" />, FRESH, ["project:read"]);
		await screen.findByRole("heading", { name: "Getting started" });
		expect(screen.getAllByRole("listitem")).toHaveLength(1);
		expect(screen.getByText("Create a project")).toBeTruthy();
	});

	it("can be dismissed, stays dismissed and can be brought back", async () => {
		const user = userEvent.setup();
		const first = renderWithApi(<GettingStartedChecklist variant="overview" />, FRESH, ALL_READ);
		await screen.findByRole("heading", { name: "Getting started" });
		await user.click(screen.getByRole("button", { name: "Hide checklist" }));
		expect(screen.queryByRole("heading", { name: "Getting started" })).toBeNull();
		expect(window.localStorage.getItem(dismissalKey(undefined))).toBe("1");
		first.unmount();

		const help = renderWithApi(<GettingStartedChecklist variant="help" />, FRESH, ALL_READ);
		await user.click(await screen.findByRole("button", { name: "Show it again" }));
		expect(await screen.findByRole("heading", { name: "Getting started" })).toBeTruthy();
		expect(window.localStorage.getItem(dismissalKey(undefined))).toBeNull();
		help.unmount();
	});
});
