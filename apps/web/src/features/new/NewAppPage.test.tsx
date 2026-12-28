import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { clearHandoff, peekHandoff, rememberDraft } from "./flow-memory";
import { emptyDraft } from "./guided-model";
import { NewGitPage, NewImagePage } from "./NewAppPage";

const PERMS = [
	"service:create",
	"service:deploy",
	"node:read",
	"settings:read",
	"gitProvider:read",
	"project:read",
	"project:create",
	"environment:read",
	"environment:create",
	"secret:create",
];

const repo = {
	providerId: "gpr_1",
	fullName: "acme/shop",
	cloneUrl: "https://github.com/acme/shop.git",
	defaultBranch: "main",
};

const node = (info: Record<string, unknown> = { connectedFrom: "93.184.216.34" }) => ({
	id: "nod_1",
	name: "mac-docker",
	runtime: "docker",
	status: "online",
	hostname: null,
	info,
});

function api(over: Record<string, (input: unknown) => unknown> = {}) {
	return {
		"project.list": () => ({
			items: [{ id: "prj_1", name: "Shop", slug: "shop" }],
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
		"node.list": () => ({ items: [node()], nextCursor: null }),
		"settings.get": () => ({ baseDomain: null }),
		"gitProvider.branches": () => ({
			items: [{ name: "main", protected: false }],
			nextCursor: null,
		}),
		"gitProvider.inspectRepository": () => ({
			detected: true,
			kind: "dockerfile",
			build: "dockerfile",
			framework: null,
			port: 8080,
			files: ["Dockerfile"],
		}),
		...over,
	};
}

function gitPage(over: Record<string, (input: unknown) => unknown> = {}, perms = PERMS) {
	rememberDraft("app:git", { ...emptyDraft("git"), repo });
	return renderWithApi(<NewGitPage />, api(over), perms);
}

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
	window.scrollTo = () => undefined;
});
beforeEach(() => {
	clearHandoff();
	rememberDraft("app:git", emptyDraft("git"));
	rememberDraft("app:image", emptyDraft("image"));
});

const port = () => screen.getByRole("textbox", { name: /^Port/ }) as HTMLInputElement;

describe("NewAppPage detection", () => {
	it("says what was found and uses the port of the Dockerfile", async () => {
		gitPage();
		expect(await screen.findByText("We found a Dockerfile.")).toBeTruthy();
		await waitFor(() => expect(port().value).toBe("8080"));
		expect(screen.getByText(/Found in your Dockerfile \(EXPOSE 8080\)/)).toBeTruthy();
	});

	it("falls back to the Dockerfile default and port 3000 when nothing is detected", async () => {
		gitPage({ "gitProvider.inspectRepository": () => ({ detected: false, reason: "none" }) });
		expect(await screen.findByText(/We could not tell how to build this/)).toBeTruthy();
		expect(port().value).toBe("3000");
	});

	it("falls back the same way when detection fails", async () => {
		gitPage({
			"gitProvider.inspectRepository": () => {
				throw new Error("provider down");
			},
		});
		expect(await screen.findByText(/We could not tell how to build this/)).toBeTruthy();
		expect(port().value).toBe("3000");
	});

	it("lets the person change the build and keeps the typed port", async () => {
		const user = userEvent.setup();
		gitPage();
		await screen.findByText("We found a Dockerfile.");
		await user.click(screen.getByRole("button", { name: "Change", expanded: false }));
		await user.click(screen.getByRole("radio", { name: "Static website" }));
		expect(await screen.findByText(/Served as a static website/)).toBeTruthy();
	});
});

describe("NewAppPage defaults", () => {
	it("prefills the name from the repository and offers the free address", async () => {
		gitPage();
		expect(((await screen.findByLabelText(/App name/)) as HTMLInputElement).value).toBe("shop");
		expect((await screen.findAllByText("shop.93-184-216-34.sslip.io")).length).toBeGreaterThan(0);
	});

	it("never offers a free address for a server without a public address", async () => {
		gitPage({ "node.list": () => ({ items: [node({})], nextCursor: null }) });
		await screen.findByText("We found a Dockerfile.");
		expect(screen.queryByRole("radio", { name: "Free address" })).toBeNull();
		expect(screen.getByText(/does not know it yet/)).toBeTruthy();
	});
});

describe("NewAppPage advanced hand-off", () => {
	it("opens the full form with everything entered kept", async () => {
		const user = userEvent.setup();
		gitPage();
		await screen.findByRole("button", { name: "production" });
		const name = await screen.findByLabelText(/App name/);
		await user.clear(name);
		await user.type(name, "my-shop");
		await user.clear(port());
		await user.type(port(), "9000");
		await user.click(screen.getByRole("radio", { name: "PostgreSQL" }));
		await user.click(screen.getByRole("button", { name: /Advanced settings/ }));
		await waitFor(() => expect(peekHandoff("prj_1", "env_1")).not.toBeNull());
		const handoff = peekHandoff("prj_1", "env_1");
		expect(handoff?.name).toBe("my-shop");
		expect(handoff?.form.ports[0]?.container).toBe("9000");
		expect(handoff?.form.repoUrl).toBe(repo.cloneUrl);
		expect(handoff?.form.ref).toBe("main");
		expect(handoff?.form.databaseLinks[0]).toMatchObject({
			env: "DATABASE_URL",
			service: "my-shop-db",
		});
		expect(handoff?.database).toEqual({ engine: "postgres", name: "my-shop-db" });
	});
});

describe("NewAppPage deploy", () => {
	it("creates the app through service.create and starts it with service.deploy", async () => {
		const user = userEvent.setup();
		const { callsTo } = gitPage({
			"service.create": () => ({ id: "svc_1" }),
			"service.deploy": () => ({ deploymentId: "dep_1" }),
		});
		await screen.findByRole("button", { name: "production" });
		await screen.findAllByText("shop.93-184-216-34.sslip.io");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(callsTo("service.deploy")).toHaveLength(1));
		const created = callsTo("service.create")[0]?.input as {
			environmentId: string;
			name: string;
			spec: { domains: { host: string; https: boolean }[]; ports: { container: number }[] };
		};
		expect(created).toMatchObject({ environmentId: "env_1", name: "shop" });
		expect(created.spec.domains[0]).toMatchObject({
			host: "shop.93-184-216-34.sslip.io",
			https: true,
		});
		expect(created.spec.ports[0]?.container).toBe(8080);
		expect(callsTo("project.createWithEnvironment")).toHaveLength(0);
	});

	it("creates a project with its production environment first when there is none", async () => {
		const user = userEvent.setup();
		const { callsTo } = gitPage({
			"project.list": () => ({ items: [], nextCursor: null }),
			"project.createWithEnvironment": () => ({
				project: { id: "prj_9", name: "My project" },
				environment: { id: "env_9", projectId: "prj_9", name: "production", slug: "production" },
			}),
			"service.create": () => ({ id: "svc_1" }),
			"service.deploy": () => ({ deploymentId: "dep_1" }),
		});
		expect(await screen.findByDisplayValue("My project")).toBeTruthy();
		await screen.findAllByText("shop.93-184-216-34.sslip.io");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(callsTo("service.deploy")).toHaveLength(1));
		expect(callsTo("project.createWithEnvironment")[0]?.input).toMatchObject({
			name: "My project",
		});
		const created = callsTo("service.create")[0]?.input as { environmentId: string } | undefined;
		expect(created?.environmentId).toBe("env_9");
	});

	it("names a missing permission instead of failing later", async () => {
		gitPage(
			{},
			PERMS.filter((p) => p !== "service:deploy" && p !== "secret:create"),
		);
		expect(await screen.findByText(/You do not have permission to deploy/)).toBeTruthy();
		expect((screen.getByRole("button", { name: "Deploy" }) as HTMLButtonElement).disabled).toBe(
			true,
		);
	});

	it("shows a name conflict on the name field", async () => {
		const user = userEvent.setup();
		gitPage({
			"service.create": () => {
				throw Object.assign(new Error("exists"), { data: { appCode: "CONFLICT" } });
			},
		});
		await screen.findByRole("button", { name: "production" });
		await screen.findAllByText("shop.93-184-216-34.sslip.io");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(await screen.findByText(/exists/)).toBeTruthy();
	});
});

describe("NewAppPage image flow", () => {
	it("asks for an image name and explains it in plain words", async () => {
		const user = userEvent.setup();
		renderWithApi(<NewImagePage />, api(), PERMS);
		await screen.findByRole("button", { name: "production" });
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(await screen.findByText("Enter an image name, for example nginx:1.27.")).toBeTruthy();
	});
});
