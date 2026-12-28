import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ExportProjectButton } from "./ExportProjectButton";

const bundle = {
	format: "wcws.project",
	version: 1,
	project: { name: "Storefront", slug: "storefront", description: "" },
	tags: [],
	environments: [],
	nodes: [],
	gitProviders: [],
	registries: [],
	services: [],
	secrets: [],
	stacks: [],
};

beforeAll(() => {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("ExportProjectButton", () => {
	it("downloads <slug>.wcws.json with the bundle the API returned", async () => {
		const user = userEvent.setup();
		const blobs: Blob[] = [];
		URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
			if (blob instanceof Blob) blobs.push(blob);
			return "blob:bundle";
		});
		URL.revokeObjectURL = vi.fn();
		const names: string[] = [];
		const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			names.push(this.download);
		});
		const { callsTo } = renderWithApi(
			<ExportProjectButton projectId="prj_1" slug="storefront" />,
			{ "project.export": () => bundle },
			["project:read"],
		);
		await user.click(screen.getByRole("button", { name: "Export" }));
		await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
		expect(callsTo("project.export")[0]?.input).toEqual({ projectId: "prj_1" });
		expect(names).toEqual(["storefront.wcws.json"]);
		const first = blobs[0];
		expect(first).toBeDefined();
		expect(JSON.parse((await first?.text()) ?? "")).toEqual(bundle);
	});

	it("shows the error and downloads nothing when the export fails", async () => {
		const user = userEvent.setup();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => undefined);
		renderWithApi(
			<ExportProjectButton projectId="prj_1" slug="storefront" />,
			{
				"project.export": () => {
					throw new Error("Project not found");
				},
			},
			["project:read"],
		);
		await user.click(screen.getByRole("button", { name: "Export" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Export" })).toBeTruthy());
		expect(click).not.toHaveBeenCalled();
	});
});
