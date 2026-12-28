import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ExternalAccessPanel } from "./ExternalAccessPanel";

const off = {
	enabled: false,
	port: null,
	containerPort: 5432,
	host: null,
	nodeName: "edge-1",
	suggestedPort: 15432,
	canEnable: true,
	disabledReason: null,
	connectionString: null,
};

const on = {
	...off,
	enabled: true,
	port: 15432,
	host: "203.0.113.7",
	connectionString: "postgresql://app:********@203.0.113.7:15432/orders",
};

const panel = <ExternalAccessPanel databaseId="svc_db" />;
const update = ["service:read", "service:update"];

describe("ExternalAccessPanel", () => {
	it("is off by default and the switch is the only thing to turn on", async () => {
		renderWithApi(panel, { "database.externalAccess": () => off }, update);
		const toggle = await screen.findByRole("switch", {
			name: "Allow connections from the internet",
		});
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(screen.queryByText("External host")).toBeNull();
	});

	it("shows the reason computed by the server and disables the switch when the policy forbids it", async () => {
		const reason =
			"Published ports are turned off by the organization policy. An owner or admin can allow them under Settings, Policy.";
		renderWithApi(
			panel,
			{ "database.externalAccess": () => ({ ...off, canEnable: false, disabledReason: reason }) },
			// No settings:read: the reason still arrives with the answer.
			update,
		);
		const toggle = await screen.findByRole("switch", {
			name: "Allow connections from the internet",
		});
		expect(toggle.hasAttribute("disabled")).toBe(true);
		expect(screen.getByRole("note").textContent).toBe(reason);
	});

	it("disables the switch without service:update, and says so", async () => {
		renderWithApi(panel, { "database.externalAccess": () => off }, ["service:read"]);
		const toggle = await screen.findByRole("switch", {
			name: "Allow connections from the internet",
		});
		expect(toggle.hasAttribute("disabled")).toBe(true);
		expect(screen.getByText(/needs the service:update permission/)).toBeTruthy();
	});

	it("asks with a warning and a suggested port before it opens the port", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{
				"database.externalAccess": () => off,
				"database.setExternalAccess": () => ({
					access: on,
					deploymentId: "dep_1",
					deployError: null,
				}),
			},
			update,
		);
		await user.click(
			await screen.findByRole("switch", { name: "Allow connections from the internet" }),
		);
		expect(await screen.findByText("Open the database port to the internet?")).toBeTruthy();
		expect(screen.getAllByText(/most common ways servers get breached/).length).toBeGreaterThan(0);
		const port = screen.getByRole("textbox", { name: "External port" }) as HTMLInputElement;
		expect(port.value).toBe("15432");
		expect(screen.getByText(/Berth only sees its own services/)).toBeTruthy();

		await user.clear(port);
		await user.type(port, "80");
		expect(await screen.findByText("Use a port from 1024 to 65535.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Open the port" }).hasAttribute("disabled")).toBe(
			true,
		);

		await user.clear(port);
		await user.type(port, "15555");
		await user.click(screen.getByRole("button", { name: "Open the port" }));
		await waitFor(() => expect(callsTo("database.setExternalAccess")).toHaveLength(1));
		expect(callsTo("database.setExternalAccess")[0]?.input).toEqual({
			id: "svc_db",
			enabled: true,
			port: 15555,
		});
	});

	it("keeps the dialog open and shows the policy refusal", async () => {
		const user = userEvent.setup();
		renderWithApi(
			panel,
			{
				"database.externalAccess": () => off,
				"database.setExternalAccess": () => {
					throw new Error(
						"Spec rejected: ports.0.publish.hostPort: Host port 15432/tcp is already published.",
					);
				},
			},
			update,
		);
		await user.click(
			await screen.findByRole("switch", { name: "Allow connections from the internet" }),
		);
		await user.click(await screen.findByRole("button", { name: "Open the port" }));
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.getByText(/already published/)).toBeTruthy();
		expect(screen.getByText("Open the database port to the internet?")).toBeTruthy();
	});

	it("shows host, port and the warning while on, and closes the port after a confirmation", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{
				"database.externalAccess": () => on,
				"database.setExternalAccess": () => ({
					access: off,
					deploymentId: "dep_2",
					deployError: null,
				}),
			},
			update,
		);
		const toggle = await screen.findByRole("switch", {
			name: "Allow connections from the internet",
		});
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByText("203.0.113.7")).toBeTruthy();
		expect(screen.getByText("15432")).toBeTruthy();
		expect(screen.getByText(/most common ways servers get breached/)).toBeTruthy();

		await user.click(toggle);
		expect(await screen.findByText("Close the database port?")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Close the port" }));
		await waitFor(() => expect(callsTo("database.setExternalAccess")).toHaveLength(1));
		expect(callsTo("database.setExternalAccess")[0]?.input).toEqual({
			id: "svc_db",
			enabled: false,
		});
	});

	it("says the address is unknown instead of guessing", async () => {
		renderWithApi(panel, { "database.externalAccess": () => ({ ...on, host: null }) }, update);
		expect(await screen.findByText(/Unknown. Use the address of edge-1/)).toBeTruthy();
	});

	it("can still close the port after the policy was tightened", async () => {
		renderWithApi(
			panel,
			{
				"database.externalAccess": () => ({
					...on,
					canEnable: false,
					disabledReason: "Published ports are turned off by the organization policy.",
				}),
			},
			update,
		);
		const toggle = await screen.findByRole("switch", {
			name: "Allow connections from the internet",
		});
		expect(toggle.hasAttribute("disabled")).toBe(false);
	});
});
