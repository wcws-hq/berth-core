import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ConnectionPanel } from "./ConnectionPanel";

const connection = {
	id: "svc_1",
	name: "orders-db",
	engine: "postgres",
	host: "orders-db",
	port: 5432,
	username: "app",
	databaseName: "orders",
	scope: "environment",
	passwordSecret: "ORDERS_DB_PASSWORD",
	connectionString: "postgresql://app:********@orders-db:5432/orders",
	external: null,
};

const externalConnection = {
	...connection,
	external: {
		host: "203.0.113.7",
		port: 15432,
		connectionString: "postgresql://app:********@203.0.113.7:15432/orders",
	},
};

// DecryptedText measures text on a canvas; jsdom has none.
beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

const panel = <ConnectionPanel databaseId="svc_1" databaseName="orders-db" />;

describe("ConnectionPanel", () => {
	it("shows host, port and a masked string without touching the reveal endpoint", async () => {
		const { callsTo } = renderWithApi(panel, { "database.connection": () => connection }, [
			"service:read",
			"secret:reveal",
		]);
		expect(await screen.findByText("orders-db:5432", { exact: false })).toBeTruthy();
		expect(screen.getByText("5432")).toBeTruthy();
		expect(screen.getByText(/postgresql:\/\/app:\u2022+@orders-db:5432\/orders/)).toBeTruthy();
		expect(screen.queryByText(/real-password/)).toBeNull();
		expect(callsTo("database.revealConnection")).toHaveLength(0);
		expect(screen.getByText(/It is not published on the node/)).toBeTruthy();
		expect(screen.queryByText("External connection string")).toBeNull();
	});

	it("reveals through the audited call on demand, then hides again", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{
				"database.connection": () => connection,
				"database.revealConnection": () => ({
					...connection,
					password: "real-password",
					rootPassword: null,
					connectionString: "postgresql://app:real-password@orders-db:5432/orders",
					externalConnectionString: null,
				}),
			},
			["service:read", "secret:reveal"],
		);
		await user.click(await screen.findByRole("button", { name: "Reveal password" }));
		await waitFor(() => expect(callsTo("database.revealConnection")).toHaveLength(1));
		expect(callsTo("database.revealConnection")[0]?.input).toEqual({ id: "svc_1" });
		const hide = await screen.findAllByRole("button", { name: /Hide password/ });
		await user.click(hide[0] as HTMLElement);
		expect(await screen.findByRole("button", { name: "Reveal password" })).toBeTruthy();
	});

	it("does not offer a reveal without the permission", async () => {
		renderWithApi(panel, { "database.connection": () => connection }, ["service:read"]);
		expect(await screen.findByText(/needs the secret:reveal permission/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Reveal password" })).toBeNull();
	});

	it("shows the external address and its masked string only while external access is on", async () => {
		renderWithApi(panel, { "database.connection": () => externalConnection }, ["service:read"]);
		expect(await screen.findByText("External connection string")).toBeTruthy();
		expect(
			screen.getByText(/postgresql:\/\/app:\u2022+@203\.0\.113\.7:15432\/orders/),
		).toBeTruthy();
		expect(screen.getByText("Host 203.0.113.7, port 15432.")).toBeTruthy();
		expect(screen.queryByText(/It is not published on the node/)).toBeNull();
		expect(document.body.textContent).not.toContain("real-password");
	});

	it("says so when the public address of the server is unknown", async () => {
		renderWithApi(
			panel,
			{
				"database.connection": () => ({
					...externalConnection,
					external: { ...externalConnection.external, host: null },
				}),
			},
			["service:read"],
		);
		expect(await screen.findByText(/does not know the public address of this server/)).toBeTruthy();
	});

	it("offers Change password only with both secret:update and service:update", async () => {
		const first = renderWithApi(panel, { "database.connection": () => connection }, [
			"service:read",
			"secret:update",
		]);
		await screen.findByText("5432");
		expect(screen.queryByRole("button", { name: "Change password" })).toBeNull();
		first.unmount();

		renderWithApi(panel, { "database.connection": () => connection }, [
			"service:read",
			"secret:update",
			"service:update",
		]);
		expect(await screen.findByRole("button", { name: "Change password" })).toBeTruthy();
	});
});
