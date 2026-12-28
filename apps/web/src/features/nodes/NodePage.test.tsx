import { screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";
import { BUILT_IN_BRANDING } from "@/features/branding/branding-model";
import { renderWithApi } from "../../../test/trpc-harness";
import { NodePage } from "./NodePage";

const nodeDto = (over: Record<string, unknown> = {}) => ({
	id: "nod_1",
	name: "apps-1",
	status: "online",
	runtime: "docker",
	capabilities: ["deploy", "build"],
	hostname: "apps-1.internal",
	agentVersion: "0.5.2",
	info: { os: "linux", arch: "amd64", cpus: 4, memoryMiB: 8192, runtimeVersion: "docker 29.1.3" },
	prepare: null,
	labels: {},
	local: false,
	serviceCount: 2,
	certExpiresAt: "2027-01-01T00:00:00.000Z",
	lastSeenAt: new Date(Date.now() - 12_000).toISOString(),
	revokedAt: null,
	createdAt: "2026-03-01T00:00:00.000Z",
	updatedAt: "2026-03-01T00:00:00.000Z",
	...over,
});

function render(over: Record<string, unknown> = {}) {
	return renderWithApi(
		<Routes>
			<Route path="/nodes/:nodeId" element={<NodePage />} />
		</Routes>,
		{
			"branding.get": () => BUILT_IN_BRANDING,
			"node.get": () => nodeDto(over),
			"service.list": () => ({ items: [], nextCursor: null }),
			"updates.agents": () => ({ nodes: [] }),
		},
		["node:read", "node:update", "node:delete", "service:read"],
		"/nodes/nod_1",
	);
}

describe("server page", () => {
	it("keeps Rename and Prepare in the header and puts Revoke and Delete in the danger zone", async () => {
		render();
		const zone = within(await screen.findByRole("region", { name: "Danger zone" }));
		expect(screen.getAllByRole("button", { name: "Rename" })).toHaveLength(1);
		expect(screen.getAllByRole("button", { name: "Prepare" })).toHaveLength(1);
		expect(zone.queryByRole("button", { name: "Rename" })).toBeNull();
		expect(screen.getAllByRole("button", { name: "Revoke" })).toHaveLength(1);
		expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(1);
		expect(zone.getByRole("button", { name: "Revoke" })).toBeTruthy();
		expect(zone.getByRole("button", { name: "Delete" })).toBeTruthy();
	});

	it("shows when the agent was last seen once, under the title", async () => {
		const { container } = render();
		await screen.findByRole("region", { name: "Danger zone" });
		const seen = screen.getAllByText(/Last seen/);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.textContent).toMatch(/^Last seen \d+s ago$/);
		expect(container.querySelector("header")?.contains(seen[0] ?? null)).toBe(true);
		expect(screen.queryByText(/Heartbeat/)).toBeNull();
	});

	it("says a server that never connected never connected", async () => {
		render({ lastSeenAt: null, status: "pending" });
		await screen.findByRole("region", { name: "Danger zone" });
		await waitFor(() => expect(screen.getAllByText("Never connected").length).toBeGreaterThan(0));
		expect(screen.queryByText(/Last seen/)).toBeNull();
	});

	it("disables Delete with the reason while apps still run on the server", async () => {
		render({ serviceCount: 2 });
		const zone = within(await screen.findByRole("region", { name: "Danger zone" }));
		expect((zone.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
		expect(
			zone.getByText("2 apps and databases still run on this server. Remove or move them first."),
		).toBeTruthy();
	});

	it("tags the server the control plane runs on, and only that one", async () => {
		const view = render({ local: true });
		await screen.findByRole("region", { name: "Danger zone" });
		expect(screen.getAllByText("This server").length).toBe(1);
		view.unmount();
		render({ local: false });
		await screen.findByRole("region", { name: "Danger zone" });
		expect(screen.queryByText("This server")).toBeNull();
	});
});
