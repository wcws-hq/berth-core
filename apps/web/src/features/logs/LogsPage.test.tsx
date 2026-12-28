import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { LogsPage } from "./LogsPage";

const service = (over: Record<string, unknown>) => ({
	kind: "app",
	engine: null,
	environmentId: "env_prod",
	environmentName: "Production",
	environmentSlug: "production",
	projectId: "prj_shop",
	projectName: "Shop",
	projectSlug: "shop",
	nodeId: "nod_1",
	desiredState: "running",
	lastDeployment: "succeeded",
	replicas: 1,
	exposure: "internal",
	source: { type: "image", image: "acme/app:1" },
	domains: [],
	createdAt: "2026-03-01T00:00:00.000Z",
	updatedAt: "2026-03-01T00:00:00.000Z",
	...over,
});

const SERVICES = [
	service({ id: "svc_api", name: "api" }),
	service({ id: "svc_worker", name: "worker" }),
	service({
		id: "svc_db",
		name: "shop-db",
		kind: "database",
		engine: "postgres",
	}),
	service({
		id: "svc_staging",
		name: "api-staging",
		environmentId: "env_staging",
		environmentName: "Staging",
		lastDeployment: "failed",
	}),
	service({
		id: "svc_wiki",
		name: "wiki",
		projectId: "prj_wiki",
		projectName: "Wiki",
		desiredState: "stopped",
	}),
	service({
		id: "svc_new",
		name: "fresh",
		projectId: "prj_wiki",
		projectName: "Wiki",
		lastDeployment: null,
	}),
];

const handlers = (items: unknown[] = SERVICES) => ({
	"service.list": () => ({ items, nextCursor: null }),
	"service.logs": () => ({ channel: "stdout", data: "hello\n", seq: 0 }),
});

const ALLOWED = ["logs:read", "service:read"];

function Search() {
	return <output data-testid="search">{useLocation().search}</output>;
}

const page = (items?: unknown[], route = "/logs", permissions: readonly string[] = ALLOWED) =>
	renderWithApi(
		<>
			<LogsPage />
			<Search />
		</>,
		handlers(items),
		permissions,
		route,
	);

/** The service ids the page asked the log stream for, in order. */
const streamedIds = (view: { callsTo: (path: string) => { input: unknown }[] }): string[] =>
	view.callsTo("service.logs").flatMap(({ input }) => {
		const id = typeof input === "object" && input !== null && "id" in input ? input.id : null;
		return typeof id === "string" ? [id] : [];
	});

describe("Logs page", () => {
	it("opens the first running service when no service is in the address", async () => {
		const view = page();
		const trigger = await screen.findByRole("combobox", { name: "Service" });
		await waitFor(() => expect(streamedIds(view)).toContain("svc_api"));
		expect(within(trigger).getByText("api")).toBeTruthy();
		expect(within(trigger).getByText("Shop / Production")).toBeTruthy();
	});

	it("preselects the service named in the address", async () => {
		const view = page(undefined, "/logs?service=svc_worker");
		const trigger = await screen.findByRole("combobox", { name: "Service" });
		expect(within(trigger).getByText("worker")).toBeTruthy();
		await waitFor(() => expect(streamedIds(view)).toEqual(["svc_worker"]));
	});

	it("falls back to the first service and says so when the address names one that is gone", async () => {
		page(undefined, "/logs?service=svc_gone");
		expect(await screen.findByText(/does not exist or you cannot see it/)).toBeTruthy();
		expect(
			within(await screen.findByRole("combobox", { name: "Service" })).getByText("api"),
		).toBeTruthy();
	});

	it("groups services under project and environment, apps before databases", async () => {
		const user = userEvent.setup();
		page();
		await user.click(await screen.findByRole("combobox", { name: "Service" }));
		const list = await screen.findByRole("listbox", { name: "Services" });
		const groups = within(list)
			.getAllByRole("group")
			.map((g) => g.getAttribute("aria-labelledby"))
			.map((id) => (id ? (document.getElementById(id)?.textContent ?? "") : ""));
		expect(groups).toEqual(["Shop / Production", "Shop / Staging", "Wiki / Production"]);
		const production = within(list).getByRole("group", { name: "Shop / Production" });
		expect(
			within(production)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([
			expect.stringContaining("api"),
			expect.stringContaining("worker"),
			expect.stringContaining("shop-db"),
		]);
		expect(within(production).getByRole("option", { name: /shop-db/ }).textContent).toContain(
			"postgres",
		);
		// Each option carries the state of its service in its name.
		expect(within(list).getByRole("option", { name: /api-staging/ }).textContent).toContain(
			"api-staging",
		);
		expect(within(list).getAllByRole("img", { name: "Deploy failed" })).toHaveLength(1);
	});

	it("searches across project, environment and service name", async () => {
		const user = userEvent.setup();
		page();
		await user.click(await screen.findByRole("combobox", { name: "Service" }));
		const search = await screen.findByRole("combobox", { name: "Search services" });
		await user.type(search, "staging");
		const list = screen.getByRole("listbox", { name: "Services" });
		expect(within(list).getAllByRole("option")).toHaveLength(1);
		expect(within(list).getByRole("option", { name: /api-staging/ })).toBeTruthy();
		await user.clear(search);
		await user.type(search, "wiki");
		expect(within(list).getAllByRole("option")).toHaveLength(2);
		await user.clear(search);
		await user.type(search, "nothing like this");
		expect(within(list).queryAllByRole("option")).toHaveLength(0);
		expect(screen.getByText("No services match")).toBeTruthy();
	});

	it("remembers the choice in the address and streams the chosen service", async () => {
		const user = userEvent.setup();
		const view = page();
		await user.click(await screen.findByRole("combobox", { name: "Service" }));
		await user.click(await screen.findByRole("option", { name: /worker/ }));
		await waitFor(() =>
			expect(screen.getByTestId("search").textContent).toBe("?service=svc_worker"),
		);
		await waitFor(() => expect(streamedIds(view)).toContain("svc_worker"));
	});

	it("says a stopped service is not running and still asks for its history", async () => {
		const view = page(undefined, "/logs?service=svc_wiki");
		expect(await screen.findByText(/wiki is stopped\. Showing the history/)).toBeTruthy();
		await waitFor(() => expect(streamedIds(view)).toEqual(["svc_wiki"]));
	});

	it("says a failed deployment may not be running and keeps showing history", async () => {
		const view = page(undefined, "/logs?service=svc_staging");
		expect(await screen.findByText(/latest deployment of api-staging failed/)).toBeTruthy();
		await waitFor(() => expect(streamedIds(view)).toEqual(["svc_staging"]));
	});

	it("does not stream a service that was never deployed", async () => {
		const view = page(undefined, "/logs?service=svc_new");
		expect(await screen.findByText(/fresh has never been deployed/)).toBeTruthy();
		expect(streamedIds(view)).toEqual([]);
	});

	it("leads to creating something when there are no services", async () => {
		const view = page([], "/logs", [...ALLOWED, "service:create"]);
		expect(await screen.findByText("No apps or databases yet")).toBeTruthy();
		const create = screen.getByRole("link", { name: "New app or database" });
		expect(create.getAttribute("href")).toContain("/new");
		expect(screen.queryByRole("combobox", { name: "Service" })).toBeNull();
		expect(streamedIds(view)).toEqual([]);
	});

	it("needs the logs:read permission and asks for nothing without it", async () => {
		const view = page(undefined, "/logs", ["service:read"]);
		expect(await screen.findByText("You do not have access to this")).toBeTruthy();
		expect(screen.getByText("logs:read")).toBeTruthy();
		expect(view.callsTo("service.list")).toHaveLength(0);
		expect(streamedIds(view)).toEqual([]);
	});
});
