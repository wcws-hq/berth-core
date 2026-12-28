import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { DeployProgressPage } from "./DeployProgressPage";

const tail = vi.hoisted(() => ({
	lines: [] as { id: number; ts: string; stream: string; text: string }[],
}));
vi.mock("@/features/deployments/use-deployment-tail", () => ({
	useDeploymentTail: () => ({ lines: tail.lines, done: true, connecting: false, error: null }),
}));
vi.mock("@/features/deployments/use-deployment-events", () => ({
	useDeploymentEvents: () => ({}),
}));

const deployment = (over: Record<string, unknown> = {}) => ({
	id: "dep_1",
	serviceId: "svc_1",
	serviceName: "shop",
	projectId: "prj_1",
	projectName: "Shop",
	environmentName: "production",
	status: "succeeded",
	error: null,
	finishedAt: "2026-03-01T00:00:00.000Z",
	...over,
});

const service = (source: unknown, domains: unknown[] = []) => ({
	id: "svc_1",
	name: "shop",
	spec: { source, domains, ports: [{ container: 3000 }] },
});

const git = { type: "git", repoUrl: "https://github.com/acme/shop.git", ref: "main" };
const PERMS = ["deployment:read", "service:read", "service:deploy"];

function open(
	handlers: Record<string, (input: unknown) => unknown>,
	route = "/new/progress/svc_1?deployment=dep_1",
) {
	return renderWithApi(
		<Routes>
			<Route path="/new/progress/:serviceId" element={<DeployProgressPage />} />
		</Routes>,
		handlers,
		PERMS,
		route,
	);
}

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
beforeEach(() => {
	tail.lines = [];
});

describe("DeployProgressPage success", () => {
	it("shows Live, a prominent Open site button and the next links", async () => {
		open({
			"deployment.get": () => deployment(),
			"service.get": () =>
				service(git, [{ host: "shop.93-184-216-34.sslip.io", https: true, path: "/" }]),
		});
		expect(await screen.findByRole("heading", { name: "Your app is live" })).toBeTruthy();
		const site = screen.getByRole("link", { name: "Open site" });
		expect(site.getAttribute("href")).toBe("https://shop.93-184-216-34.sslip.io");
		expect(site.getAttribute("target")).toBe("_blank");
		const steps = screen.getByRole("list", { name: "Deployment progress" });
		expect(
			within(steps)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["Queued, done", "Building, done", "Starting, done", "Live, done"]);
		expect(screen.getByRole("link", { name: "Open the app page" }).getAttribute("href")).toBe(
			"/projects/prj_1/services/svc_1",
		);
		expect(screen.getByRole("link", { name: "Logs" }).getAttribute("href")).toContain("tab=logs");
		expect(screen.getByRole("link", { name: "Domain settings" }).getAttribute("href")).toContain(
			"tab=domains",
		);
		expect(screen.queryByRole("button", { name: /Validate DNS/ })).toBeNull();
	});

	it("offers the DNS check for your own domain", async () => {
		open({
			"deployment.get": () => deployment(),
			"service.get": () => service(git, [{ host: "app.example.com", https: true, path: "/" }]),
		});
		const check = await screen.findByRole("button", { name: /Validate DNS/ });
		expect(check.textContent).toContain("Validate DNS");
		expect(screen.getByText("app.example.com")).toBeTruthy();
	});

	it("says there is no site yet when the app has no domain", async () => {
		open({ "deployment.get": () => deployment(), "service.get": () => service(git) });
		expect(await screen.findByText(/has no domain yet/)).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Open site" })).toBeNull();
	});
});

describe("DeployProgressPage in flight", () => {
	it("shows the current step while building and a streaming log", async () => {
		open({
			"deployment.get": () => deployment({ status: "building", finishedAt: null }),
			"service.get": () => service(git),
		});
		expect(await screen.findByRole("heading", { name: /Deploying shop/ })).toBeTruthy();
		const steps = screen.getByRole("list", { name: "Deployment progress" });
		expect(
			within(steps)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["Queued, done", "Building, in progress", "Starting, waiting", "Live, waiting"]);
		expect(screen.getByRole("region", { name: "Build log" })).toBeTruthy();
	});

	it("calls the second step Preparing for an image", async () => {
		open({
			"deployment.get": () => deployment({ status: "queued", finishedAt: null }),
			"service.get": () => service({ type: "image", image: "nginx:1.27" }),
		});
		expect(await screen.findByText(/Preparing/)).toBeTruthy();
	});
});

describe("DeployProgressPage failure", () => {
	it("explains a failed health check with the port to look at", async () => {
		tail.lines = [
			{ id: 1, ts: "2026-03-01T00:00:00.000Z", stream: "system", text: "Stage: building" },
			{ id: 2, ts: "2026-03-01T00:01:00.000Z", stream: "system", text: "Stage: healthcheck" },
		];
		open({
			"deployment.get": () => deployment({ status: "failed", error: "unhealthy" }),
			"service.get": () => service(git),
		});
		const alert = await screen.findByRole("alert", { name: "What went wrong" });
		expect(within(alert).getByText("The app started but did not answer")).toBeTruthy();
		expect(within(alert).getByText(/port 3000/)).toBeTruthy();
		const steps = screen.getByRole("list", { name: "Deployment progress" });
		expect(within(steps).getAllByRole("listitem")[2]?.textContent).toBe("Starting, failed");
	});

	it("explains a failed build and offers the next actions", async () => {
		tail.lines = [
			{ id: 1, ts: "2026-03-01T00:00:00.000Z", stream: "system", text: "Stage: building" },
		];
		const user = userEvent.setup();
		const { callsTo } = open({
			"deployment.get": () => deployment({ status: "failed", error: "build exited 1" }),
			"service.get": () => service(git),
			"service.deploy": () => ({ deploymentId: "dep_2" }),
		});
		const alert = await screen.findByRole("alert", { name: "What went wrong" });
		expect(within(alert).getByText("The build stopped with an error")).toBeTruthy();
		expect(
			within(alert).getByRole("link", { name: "Change app settings" }).getAttribute("href"),
		).toContain("tab=configuration");
		expect(
			within(alert).getByRole("link", { name: "Open the full log" }).getAttribute("href"),
		).toBe("/deployments/dep_1");
		const steps = screen.getByRole("list", { name: "Deployment progress" });
		expect(within(steps).getAllByRole("listitem")[1]?.textContent).toBe("Building, failed");
		await user.click(within(alert).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(callsTo("service.deploy")).toHaveLength(1));
		expect(callsTo("service.deploy")[0]?.input).toEqual({ id: "svc_1" });
	});

	it("points a refused image pull at the registries", async () => {
		open({
			"deployment.get": () =>
				deployment({ status: "failed", error: "pull access denied for acme/web" }),
			"service.get": () => service({ type: "image", image: "acme/web:1" }),
		});
		const alert = await screen.findByRole("alert", { name: "What went wrong" });
		expect(within(alert).getByText("Berth could not download the image")).toBeTruthy();
		expect(within(alert).getByRole("link", { name: "Open registries" }).getAttribute("href")).toBe(
			"/settings/registries",
		);
	});

	it("tells a rolled back deployment apart", async () => {
		open({
			"deployment.get": () => deployment({ status: "rolled_back" }),
			"service.get": () => service(git),
		});
		expect(await screen.findByText("The new version did not start properly")).toBeTruthy();
	});

	it("hides Try again from someone who cannot deploy", async () => {
		renderWithApi(
			<Routes>
				<Route path="/new/progress/:serviceId" element={<DeployProgressPage />} />
			</Routes>,
			{
				"deployment.get": () => deployment({ status: "cancelled" }),
				"service.get": () => service(git),
			},
			["deployment:read", "service:read"],
			"/new/progress/svc_1?deployment=dep_1",
		);
		await screen.findByRole("alert", { name: "What went wrong" });
		expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
	});
});

describe("DeployProgressPage without a deployment", () => {
	it("offers to start the first deployment of an app that never started one", async () => {
		const user = userEvent.setup();
		const { callsTo } = open(
			{
				"deployment.list": () => ({ items: [], nextCursor: null }),
				"service.deploy": () => ({ deploymentId: "dep_1" }),
			},
			"/new/progress/svc_1",
		);
		expect(await screen.findByRole("heading", { name: "Not deployed yet" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Deploy now" }));
		await waitFor(() => expect(callsTo("service.deploy")).toHaveLength(1));
	});
});
