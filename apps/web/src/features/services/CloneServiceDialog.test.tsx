import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { CloneServiceButton } from "./CloneServiceDialog";

const service = { id: "svc_1", name: "web", environmentId: "env_prod" };

const environments = [
	{
		id: "env_prod",
		projectId: "prj_1",
		name: "Production",
		slug: "production",
		createdAt: "2026-11-01T00:00:00Z",
	},
	{
		id: "env_stg",
		projectId: "prj_1",
		name: "Staging",
		slug: "staging",
		createdAt: "2026-11-02T00:00:00Z",
	},
];

const base = {
	"environment.list": () => ({ items: environments, nextCursor: null }),
	"project.list": () => ({ items: [{ id: "prj_1", name: "Storefront" }], nextCursor: null }),
	"service.list": (input: unknown) => ({
		items:
			(input as { environmentId?: string }).environmentId === "env_prod"
				? [{ id: "svc_1", name: "web" }]
				: [],
		nextCursor: null,
	}),
};

const copy = {
	id: "svc_2",
	name: "web-copy",
	environmentId: "env_prod",
	kind: "app",
	nodeId: "nod_1",
	currentRevision: 1,
	domainClashes: [],
	missingSecrets: [],
	needsSecrets: false,
	publishedPortsDropped: 0,
};

describe("CloneServiceButton", () => {
	it("is not offered without service:create", async () => {
		const { callsTo } = renderWithApi(<CloneServiceButton service={service} />, base, [
			"service:read",
		]);
		await waitFor(() => expect(callsTo("me.get")).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(screen.queryByRole("button", { name: "Clone" })).toBeNull();
	});

	it("suggests a free name and clones inside the same environment", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<CloneServiceButton service={service} />,
			{ ...base, "service.clone": () => copy },
			["service:create"],
		);
		await user.click(await screen.findByRole("button", { name: "Clone" }));
		const name = (await screen.findByDisplayValue("web-copy")) as HTMLInputElement;
		expect(name.value).toBe("web-copy");
		await user.click(screen.getByRole("button", { name: "Clone service" }));
		await waitFor(() => expect(callsTo("service.clone")).toHaveLength(1));
		expect(callsTo("service.clone")[0]?.input).toEqual({
			id: "svc_1",
			name: "web-copy",
			allowMissingSecrets: false,
		});
		expect(await screen.findByText("Cloned as web-copy")).toBeTruthy();
		expect(screen.getByText(/Everything was copied as it is/)).toBeTruthy();
	});

	it("blocks a taken or invalid name before the request", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(<CloneServiceButton service={service} />, base, [
			"service:create",
		]);
		await user.click(await screen.findByRole("button", { name: "Clone" }));
		const name = await screen.findByDisplayValue("web-copy");
		await user.clear(name);
		await user.type(name, "web");
		expect(await screen.findByText(/already exists/)).toBeTruthy();
		await user.clear(name);
		await user.type(name, "Not A Slug");
		expect(await screen.findByText(/lowercase letters/)).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Clone service" }) as HTMLButtonElement).disabled,
		).toBe(true);
		expect(callsTo("service.clone")).toHaveLength(0);
	});

	it("shows renamed domains and missing secrets after cloning into another environment", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<CloneServiceButton service={service} />,
			{
				...base,
				"service.clone": () => ({
					...copy,
					name: "web",
					environmentId: "env_stg",
					domainClashes: [
						{ from: "shop.example.com", to: "shop-copy.example.com", certificateDropped: true },
					],
					missingSecrets: ["DB_PASS"],
					needsSecrets: true,
				}),
			},
			["service:create"],
		);
		await user.click(await screen.findByRole("button", { name: "Clone" }));
		await screen.findByDisplayValue("web-copy");
		await user.click(screen.getByRole("combobox", { name: /Environment/ }));
		await user.click(await screen.findByRole("option", { name: "Storefront / Staging" }));
		// The name follows the target environment: nothing called web exists there.
		expect(await screen.findByDisplayValue("web-copy")).toBeTruthy();
		await user.click(screen.getByRole("switch", { name: /Clone even if secrets are missing/ }));
		await user.click(screen.getByRole("button", { name: "Clone service" }));
		await waitFor(() => expect(callsTo("service.clone")).toHaveLength(1));
		expect(callsTo("service.clone")[0]?.input).toEqual({
			id: "svc_1",
			name: "web-copy",
			targetEnvironmentId: "env_stg",
			allowMissingSecrets: true,
		});
		expect(await screen.findByText(/shop-copy\.example\.com/)).toBeTruthy();
		expect(screen.getByText(/certificate was not attached/)).toBeTruthy();
		expect(screen.getByText(/DB_PASS/)).toBeTruthy();
	});

	it("shows the server's message, naming missing secrets, and keeps the form", async () => {
		const user = userEvent.setup();
		renderWithApi(
			<CloneServiceButton service={service} />,
			{
				...base,
				"service.clone": () => {
					throw new Error("The target environment is missing secret(s) DB_PASS.");
				},
			},
			["service:create"],
		);
		await user.click(await screen.findByRole("button", { name: "Clone" }));
		await screen.findByDisplayValue("web-copy");
		await user.click(screen.getByRole("button", { name: "Clone service" }));
		expect(await screen.findByText(/missing secret\(s\) DB_PASS/)).toBeTruthy();
		expect(screen.getByRole("button", { name: "Clone service" })).toBeTruthy();
	});
});
