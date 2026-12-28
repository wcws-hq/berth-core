import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { DatabaseTerminal } from "./DatabaseTerminal";

const running = {
	serviceId: "svc_db",
	desiredState: "running",
	node: { id: "nod_1", name: "edge-1", status: "online", online: true },
	activeRevision: {
		id: "rev_1",
		number: 1,
		deploymentId: "dep_1",
		image: "postgres:17.12",
		deployedAt: "2026-01-01T00:00:00Z",
	},
	latestDeployment: {
		id: "dep_1",
		status: "succeeded",
		trigger: "manual",
		revisionId: "rev_1",
		error: null,
		queuedAt: "2026-01-01T00:00:00Z",
		finishedAt: "2026-01-01T00:00:30Z",
	},
	runtime: null,
	runtimeNote: null,
};

describe("DatabaseTerminal", () => {
	it("names the engine's client and notes that the session is audited", async () => {
		renderWithApi(
			<DatabaseTerminal databaseId="svc_db" engine="mongo" autoOpen={false} />,
			{ "service.status": () => running },
			["service:read", "terminal:exec"],
		);
		expect(await screen.findByText("Open mongosh on this database")).toBeTruthy();
		expect(screen.getByText("Terminal sessions are audited")).toBeTruthy();
		expect(screen.getByText(/direct access to the data/)).toBeTruthy();
		// The button waits for the live status; it enables once the database is known to be running.
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "Open terminal" }).hasAttribute("disabled")).toBe(
				false,
			),
		);
	});

	it("says it needs terminal:exec instead of offering a session", async () => {
		renderWithApi(
			<DatabaseTerminal databaseId="svc_db" engine="postgres" autoOpen={false} />,
			{ "service.status": () => running },
			["service:read"],
		);
		expect(await screen.findByText("You do not have access to the terminal")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Open terminal" })).toBeNull();
	});

	it("keeps the button visible but disabled, with the reason, while the database is stopped", async () => {
		renderWithApi(
			<DatabaseTerminal databaseId="svc_db" engine="redis" autoOpen={false} />,
			{ "service.status": () => ({ ...running, desiredState: "stopped" }) },
			["service:read", "terminal:exec"],
		);
		const open = await screen.findByRole("button", { name: "Open terminal" });
		await screen.findByText("The service is stopped.");
		expect(open.hasAttribute("disabled")).toBe(true);
	});
});
