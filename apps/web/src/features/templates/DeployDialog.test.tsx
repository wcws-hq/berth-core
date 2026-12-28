import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { DeployDialog } from "./DeployDialog";

const template = {
	id: "it-tools",
	name: "IT Tools",
	description: "Handy tools for developers",
	version: "2024.10.22",
	tags: ["developer-tools"],
	links: {},
	logo: null,
	services: [
		{
			name: "it-tools",
			image: "corentinth/it-tools:latest",
			ports: [80],
			volumes: [],
			dependsOn: [],
			public: true,
		},
	],
	domainSlots: [
		{
			key: "it-tools:80",
			service: "it-tools",
			port: 80,
			defaultHost: "it-tools-preview.localhost",
		},
	],
	generatedSecrets: [],
	notes: [],
};

const base = {
	"project.list": () => ({
		items: [{ id: "prj_1", name: "Tools", slug: "tools" }],
		nextCursor: null,
	}),
	"environment.list": () => ({
		items: [
			{
				id: "env_1",
				projectId: "prj_1",
				name: "production",
				slug: "production",
				createdAt: "2026-03-01T00:00:00.000Z",
			},
		],
		nextCursor: null,
	}),
	"node.list": () => ({
		items: [
			{ id: "nod_1", name: "mac-docker", runtime: "docker", status: "online", hostname: "mac" },
		],
		nextCursor: null,
	}),
	"settings.get": () => ({ baseDomain: "apps.example.com" }),
	"deployment.list": () => ({ items: [], nextCursor: null }),
	"deployment.events": () => ({
		serviceId: "svc_none",
		deploymentId: "dep_none",
		status: "queued",
		error: null,
		at: "",
	}),
};
const PERMS = [
	"template:deploy",
	"service:create",
	"secret:create",
	"settings:read",
	"project:read",
	"environment:read",
	"node:read",
	"deployment:read",
];

const result = {
	templateId: "it-tools",
	services: [{ id: "svc_1", name: "it-tools", dependsOn: [] }],
	secretNames: [],
	notes: [],
	deployments: [
		{ serviceId: "svc_1", name: "it-tools", state: "queued", deploymentId: "dep_1", error: null },
	],
	replayed: false,
};

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

/** Waits until the single project, environment and node have been preselected. */
async function targetReady() {
	for (const [label, text] of [
		["Project", "Tools"],
		["Environment", "production"],
		["Server or cluster", "mac-docker"],
	] as const) {
		await waitFor(() =>
			expect(screen.getByRole("combobox", { name: new RegExp(label) }).textContent).toContain(text),
		);
	}
}

function open(handlers: Record<string, (input: unknown) => unknown>) {
	return renderWithApi(
		<DeployDialog template={template} open onOpenChange={() => undefined} />,
		{ ...base, ...handlers },
		PERMS,
	);
}

describe("DeployDialog", () => {
	it("preselects the only project, environment and node and uses the base domain placeholder", async () => {
		open({});
		await targetReady();
		expect(await screen.findByPlaceholderText("apps.example.com")).toBeTruthy();
	});

	it("sends the chosen target, an idempotency key, and follows the created service", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({ "template.deploy": () => result });
		await targetReady();
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(await screen.findByText("Deploying IT Tools")).toBeTruthy();
		const input = callsTo("template.deploy")[0]?.input as Record<string, unknown>;
		expect(input).toMatchObject({
			templateId: "it-tools",
			environmentId: "env_1",
			nodeId: "nod_1",
			domains: {},
		});
		expect(String(input.idempotencyKey)).toMatch(/^web\./);
		expect(await screen.findByText("it-tools")).toBeTruthy();
	});

	it("sends per-service hostnames instead of a base domain, and rejects an invalid one", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({ "template.deploy": () => result });
		await targetReady();
		await user.click(screen.getByRole("switch", { name: /Choose hostnames myself/ }));
		const host = screen.getByPlaceholderText("stats.example.com");
		await user.type(host, "bad host");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(await screen.findByText("Enter a valid hostname.")).toBeTruthy();
		expect(callsTo("template.deploy")).toHaveLength(0);
		await user.clear(host);
		await user.type(host, "Tools.Example.com");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(callsTo("template.deploy")).toHaveLength(1));
		expect(callsTo("template.deploy")[0]?.input).toMatchObject({
			domains: { "it-tools:80": "tools.example.com" },
		});
		expect(callsTo("template.deploy")[0]?.input).not.toHaveProperty("baseDomain");
	});

	it("retries a failed attempt with the same key, and a changed request with a new one", async () => {
		const user = userEvent.setup();
		let attempts = 0;
		const { callsTo } = open({
			"template.deploy": () => {
				attempts += 1;
				if (attempts < 3) throw new Error("The server did not answer.");
				return result;
			},
		});
		await targetReady();
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(await screen.findByText("The server did not answer.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(callsTo("template.deploy")).toHaveLength(2));
		const [first, second] = callsTo("template.deploy").map(
			(c) => (c.input as { idempotencyKey: string }).idempotencyKey,
		);
		expect(second).toBe(first);

		await user.type(screen.getByPlaceholderText("staging"), "blue");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(callsTo("template.deploy")).toHaveLength(3));
		const keys = callsTo("template.deploy").map(
			(c) => (c.input as { idempotencyKey: string }).idempotencyKey,
		);
		const third = keys[2];
		expect(third).not.toBe(first);
	});
});
