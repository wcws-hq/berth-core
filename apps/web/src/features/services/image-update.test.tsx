import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ImageUpdateView } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ImageUpdatePanel } from "./image-update";

const view = (over: Partial<ImageUpdateView> = {}): ImageUpdateView => ({
	state: "available",
	image: "postgres:17.12",
	tag: "pinned",
	checkedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
	message: null,
	releaseNotesUrl: null,
	...over,
});

const deployed = { deploymentId: "dep_1", revision: 4, deduped: false };

function open(
	update: ImageUpdateView | null,
	permissions: readonly string[],
	kind: "service" | "database" = "service",
	extra: Record<string, (input: unknown) => unknown> = {},
) {
	return renderWithApi(
		<ImageUpdatePanel serviceId="svc_1" serviceName="main-db" kind={kind} update={update} />,
		{ "service.deploy": () => deployed, ...extra },
		permissions,
	);
}

describe("ImageUpdatePanel", () => {
	it("renders nothing for a service built from source", () => {
		const { container } = open(null, ["service:deploy"]);
		expect(container.textContent).toBe("");
	});

	it("tells an old agent plainly and offers no Update now", async () => {
		open(view({ state: "too_old" }), ["service:deploy"]);
		expect(
			await screen.findByText(
				"This server's agent is too old to check for image updates. Update the agent first.",
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("shows the message of a failed check and no Update now", async () => {
		open(view({ state: "failed", message: "The registry timed out." }), ["service:deploy"]);
		expect(await screen.findByText("The registry timed out.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
	});

	it("explains a pinned tag, shows when it was checked and links the release notes safely", async () => {
		open(view({ releaseNotesUrl: "https://github.com/postgres/postgres/releases" }), [
			"service:deploy",
		]);
		expect(await screen.findByText(/exact version/)).toBeTruthy();
		expect(screen.getByText("Checked 3h ago")).toBeTruthy();
		const link = screen.getByRole("link", { name: /Release notes/ });
		expect(link.getAttribute("href")).toBe("https://github.com/postgres/postgres/releases");
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("rel")).toBe("noopener noreferrer");
	});

	it("has no release notes link when there is none", async () => {
		open(view({ tag: "moving" }), ["service:deploy"]);
		expect(await screen.findByText(/follows new releases/)).toBeTruthy();
		expect(screen.queryByRole("link", { name: /Release notes/ })).toBeNull();
	});

	it("confirms a service update, then redeploys it with the update note", async () => {
		const user = userEvent.setup();
		const { callsTo } = open(view({ image: "ghcr.io/acme/web:latest" }), ["service:deploy"]);
		await user.click(await screen.findByRole("button", { name: "Update now" }));
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(
				/Redeploy main-db with the newest image\? The service is redeployed/,
			),
		).toBeTruthy();
		expect(callsTo("service.deploy")).toHaveLength(0);
		await user.click(within(dialog).getByRole("button", { name: "Update now" }));
		await waitFor(() => expect(callsTo("service.deploy")).toHaveLength(1));
		expect(callsTo("service.deploy")[0]?.input).toEqual({
			id: "svc_1",
			note: "Update to the newest image",
		});
	});

	it("warns a database about the restart and the same-tag limit before deploying", async () => {
		const user = userEvent.setup();
		const { callsTo } = open(view(), ["service:deploy"], "database");
		await user.click(await screen.findByRole("button", { name: "Update now" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/restarts with the newest image/)).toBeTruthy();
		expect(within(dialog).getByText(/same tag \(postgres:17\.12\)/)).toBeTruthy();
		expect(within(dialog).getByText(/not move to a new major version/)).toBeTruthy();
		expect(within(dialog).getByText(/recent backup/)).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(callsTo("service.deploy")).toHaveLength(0);
	});

	it("gives a user who cannot deploy the check but not Update now", async () => {
		const { callsTo } = open(view(), ["service:read"]);
		expect(await screen.findByRole("button", { name: "Check for updates" })).toBeTruthy();
		// The panel renders before permissions arrive; wait until they have, then look again.
		await waitFor(() => expect(callsTo("me.get")).toHaveLength(1));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Update now" })).toBeNull());
		expect(screen.getByRole("button", { name: "Check for updates" })).toBeTruthy();
	});

	it("checks for updates with the service id", async () => {
		const user = userEvent.setup();
		const { callsTo } = open(view({ state: "current" }), ["service:read"], "service", {
			"service.checkImageUpdate": () => view({ state: "current" }),
		});
		await user.click(await screen.findByRole("button", { name: "Check for updates" }));
		await waitFor(() => expect(callsTo("service.checkImageUpdate")).toHaveLength(1));
		expect(callsTo("service.checkImageUpdate")[0]?.input).toEqual({ id: "svc_1" });
	});
});
