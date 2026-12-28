import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { CloneEnvironmentDialog } from "./EnvironmentDialogs";

const base = {
	"project.list": () => ({
		items: [
			{ id: "prj_1", name: "Storefront" },
			{ id: "prj_2", name: "Internal tools" },
		],
		nextCursor: null,
	}),
};

const outcome = (name: string, extra: Record<string, unknown> = {}) => ({
	id: `svc_${name}`,
	name,
	environmentId: "env_new",
	kind: "app",
	nodeId: "nod_1",
	currentRevision: 1,
	domainClashes: [],
	missingSecrets: [],
	needsSecrets: false,
	publishedPortsDropped: 0,
	...extra,
});

const created = {
	environment: {
		id: "env_new",
		projectId: "prj_1",
		name: "QA",
		slug: "qa",
		podSecurity: "restricted",
		createdAt: "2026-11-05T00:00:00Z",
		updatedAt: "2026-11-05T00:00:00Z",
	},
	services: [
		outcome("web", {
			domainClashes: [
				{ from: "store.example.com", to: "store-copy.example.com", certificateDropped: false },
			],
			missingSecrets: ["DB_PASS"],
			needsSecrets: true,
		}),
		outcome("worker"),
	],
};

function open(handlers: Record<string, (input: unknown) => unknown>, perms: string[]) {
	const onOpen = vi.fn();
	const view = renderWithApi(
		<CloneEnvironmentDialog
			environment={{ id: "env_prod", name: "Production" }}
			projectId="prj_1"
			open
			onOpenChange={() => undefined}
			onOpen={onOpen}
		/>,
		{ ...base, ...handlers },
		perms,
	);
	return { ...view, onOpen };
}

describe("CloneEnvironmentDialog", () => {
	it("clones with services by default and reports what needs attention", async () => {
		const user = userEvent.setup();
		const { callsTo, onOpen } = open({ "environment.clone": () => created }, [
			"environment:create",
			"service:create",
		]);
		const name = await screen.findByDisplayValue("Production copy");
		await user.clear(name);
		await user.type(name, "QA");
		await user.click(screen.getByRole("button", { name: "Clone environment" }));
		await waitFor(() => expect(callsTo("environment.clone")).toHaveLength(1));
		expect(callsTo("environment.clone")[0]?.input).toEqual({
			id: "env_prod",
			name: "QA",
			projectId: "prj_1",
			includeServices: true,
		});
		expect(await screen.findByText("Created QA")).toBeTruthy();
		expect(screen.getByText(/2 services copied. Nothing was deployed./)).toBeTruthy();
		expect(screen.getByText(/store-copy\.example\.com/)).toBeTruthy();
		expect(screen.getAllByText(/DB_PASS/).length).toBeGreaterThan(0);
		// The healthy service is not listed as needing attention.
		const attention = screen.getByRole("list", { name: "Services that need attention" });
		expect(attention.textContent).toContain("web");
		expect(attention.textContent).not.toContain("worker");
		await user.click(screen.getByRole("button", { name: "Open environment" }));
		expect(onOpen).toHaveBeenCalledWith("env_new", "prj_1");
	});

	it("can leave the services behind and pick another project", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({ "environment.clone": () => ({ ...created, services: [] }) }, [
			"environment:create",
			"service:create",
		]);
		await screen.findByDisplayValue("Production copy");
		await user.click(screen.getByRole("switch", { name: /Copy the services/ }));
		await user.click(screen.getByRole("combobox", { name: /Project/ }));
		await user.click(await screen.findByRole("option", { name: "Internal tools" }));
		await user.click(screen.getByRole("button", { name: "Clone environment" }));
		await waitFor(() => expect(callsTo("environment.clone")).toHaveLength(1));
		expect(callsTo("environment.clone")[0]?.input).toMatchObject({
			projectId: "prj_2",
			includeServices: false,
		});
		expect(await screen.findByText("The environment is empty.")).toBeTruthy();
	});

	it("does not offer copying services without service:create", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({ "environment.clone": () => ({ ...created, services: [] }) }, [
			"environment:create",
		]);
		await screen.findByDisplayValue("Production copy");
		const toggle = screen.getByRole("switch", { name: /Copy the services/ });
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect((toggle as HTMLButtonElement).disabled).toBe(true);
		await user.click(screen.getByRole("button", { name: "Clone environment" }));
		await waitFor(() => expect(callsTo("environment.clone")).toHaveLength(1));
		expect(callsTo("environment.clone")[0]?.input).toMatchObject({ includeServices: false });
	});

	it("needs a name and shows a slug conflict on the name field", async () => {
		const user = userEvent.setup();
		const { callsTo } = open(
			{
				"environment.clone": () => {
					throw new Error("An environment with slug qa already exists");
				},
			},
			["environment:create", "service:create"],
		);
		const name = await screen.findByDisplayValue("Production copy");
		await user.clear(name);
		await user.click(screen.getByRole("button", { name: "Clone environment" }));
		expect(await screen.findByText("Give the new environment a name.")).toBeTruthy();
		expect(callsTo("environment.clone")).toHaveLength(0);
		await user.type(name, "QA");
		await user.click(screen.getByRole("button", { name: "Clone environment" }));
		expect(await screen.findByText(/slug qa already exists/)).toBeTruthy();
	});
});
