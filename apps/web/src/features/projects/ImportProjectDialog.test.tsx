import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ImportProjectDialog } from "./ImportProjectDialog";

const bundle = {
	format: "wcws.project",
	version: 1,
	project: { name: "Storefront", slug: "storefront", description: "" },
	tags: [],
	environments: [
		{ ref: "env-1", name: "Production", slug: "production", podSecurity: "restricted" },
	],
	nodes: [{ ref: "node-1", name: "edge", runtime: "docker" }],
	gitProviders: [],
	registries: [],
	services: [
		{
			environmentRef: "env-1",
			name: "web",
			kind: "app",
			nodeRef: "node-1",
			spec: {
				source: { type: "image", image: "nginx:1.27.2" },
				secretEnv: [{ name: "API_KEY", secretName: "api-key" }],
				ports: [{ container: 80 }],
			},
			requires: {},
		},
	],
	secrets: [],
	stacks: [],
};

const result = {
	project: { id: "prj_new", name: "Storefront", slug: "storefront" },
	environments: [{ id: "env_new", name: "Production", slug: "production" }],
	services: [{ id: "svc_1", name: "web", environmentId: "env_new", environmentSlug: "production" }],
	stacks: [],
	tags: [],
	secretsToCreate: [{ environmentId: "env_new", environmentSlug: "production", name: "api-key" }],
	stackSecretKeys: [],
	redactedValues: [
		{ environmentSlug: "production", service: "web", field: "env", key: "DB_PASSWORD" },
	],
	warnings: [],
	replayed: false,
};

const handlers = {
	"node.list": () => ({
		items: [
			{ id: "nod_1", name: "edge", runtime: "docker", status: "online", hostname: "edge" },
			{ id: "nod_2", name: "spare", runtime: "docker", status: "online", hostname: "spare" },
		],
		nextCursor: null,
	}),
	"gitProvider.list": () => ({ items: [], nextCursor: null }),
	"registry.list": () => ({ items: [], nextCursor: null }),
};
const PERMS = [
	"project:create",
	"environment:create",
	"service:create",
	"node:read",
	"gitProvider:read",
	"registry:read",
];

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

function open(extra: Record<string, (input: unknown) => unknown> = {}) {
	return renderWithApi(
		<ImportProjectDialog open onOpenChange={() => undefined} />,
		{ ...handlers, ...extra },
		PERMS,
	);
}

async function pasteAndContinue(user: ReturnType<typeof userEvent.setup>, text: string) {
	await user.click(screen.getByRole("textbox", { name: "Bundle JSON" }));
	await user.paste(text);
	await user.click(screen.getByRole("button", { name: "Continue" }));
}

describe("ImportProjectDialog", () => {
	it("explains a bundle that cannot be read, with the offending path", async () => {
		const user = userEvent.setup();
		open();
		await pasteAndContinue(user, JSON.stringify({ ...bundle, version: 2 }));
		expect(await screen.findByText("The bundle is not valid.")).toBeTruthy();
		expect(screen.getByText(/^version:/)).toBeTruthy();
		expect(screen.queryByText("Project name")).toBeNull();
	});

	it("rejects text that is not JSON without leaving the first step", async () => {
		const user = userEvent.setup();
		open();
		await user.click(screen.getByRole("textbox", { name: "Bundle JSON" }));
		await user.paste("not json");
		await user.click(screen.getByRole("button", { name: "Continue" }));
		expect(await screen.findByText("This is not valid JSON.")).toBeTruthy();
	});

	it("maps the node, reviews the secrets and imports with one idempotency key", async () => {
		const user = userEvent.setup();
		let attempts = 0;
		const { callsTo } = open({
			"project.import": () => {
				attempts += 1;
				if (attempts === 1) throw new Error("The server did not answer.");
				return result;
			},
		});
		await pasteAndContinue(user, JSON.stringify(bundle));

		// the node with the same name is preselected
		await waitFor(() =>
			expect(screen.getByRole("combobox", { name: /edge/ }).textContent).toContain("edge"),
		);
		await user.click(screen.getByRole("button", { name: "Review" }));

		expect(await screen.findByText("Secrets you create afterwards")).toBeTruthy();
		expect(screen.getByText("api-key")).toBeTruthy();
		expect(screen.getByText(/nothing is deployed/)).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "Import project" }));
		expect(await screen.findByText("The server did not answer.")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Import project" }));

		expect(await screen.findByText("Imported Storefront")).toBeTruthy();
		const inputs = callsTo("project.import").map(
			(c) => c.input as { idempotencyKey: string; nodeMap: Record<string, string> },
		);
		expect(inputs).toHaveLength(2);
		expect(inputs[0]?.idempotencyKey).toMatch(/^web\.import\./);
		expect(inputs[1]?.idempotencyKey).toBe(inputs[0]?.idempotencyKey);
		expect(inputs[0]?.nodeMap).toEqual({ "node-1": "nod_1" });
		expect(callsTo("project.import")[0]?.input).toMatchObject({
			projectName: "Storefront",
			projectSlug: "storefront",
			gitProviderMap: {},
			registryMap: {},
		});

		// the result links to the secrets of the new environment
		expect(screen.getByText("Variables left out")).toBeTruthy();
		expect(screen.getByText("DB_PASSWORD")).toBeTruthy();
		const link = screen.getByRole("link", { name: "Open secrets" });
		expect(link.getAttribute("href")).toBe("/secrets?project=prj_new&env=env_new");
		expect(within(screen.getByRole("dialog")).getByText("api-key")).toBeTruthy();
	});

	it("blocks the review while a node ref has no node", async () => {
		const user = userEvent.setup();
		const { callsTo } = open({
			"node.list": () => ({
				items: [
					{ id: "nod_1", name: "one", runtime: "docker", status: "online", hostname: null },
					{ id: "nod_2", name: "two", runtime: "docker", status: "online", hostname: null },
				],
				nextCursor: null,
			}),
		});
		await pasteAndContinue(user, JSON.stringify(bundle));
		await screen.findByText("Servers and clusters");
		await user.click(screen.getByRole("button", { name: "Review" }));
		expect(await screen.findByText("Choose where edge should run.")).toBeTruthy();
		expect(callsTo("project.import")).toHaveLength(0);
	});

	it("validates the project name and slug", async () => {
		const user = userEvent.setup();
		open();
		await pasteAndContinue(user, JSON.stringify(bundle));
		const slug = await screen.findByDisplayValue("storefront");
		await user.clear(slug);
		await user.type(slug, "Bad Slug");
		await user.click(screen.getByRole("button", { name: "Review" }));
		expect(await screen.findByText(/Lowercase letters, digits and dashes/)).toBeTruthy();
	});
});
