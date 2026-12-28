import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MAX_TAGS_PER_PROJECT } from "@wcws/shared";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ManageTagsDialog, ProjectTagsDialog } from "./TagDialogs";
import { TagFilter } from "./TagFilter";
import type { TagLike } from "./tag-model";

const tags = [
	{
		id: "tag_web",
		name: "web",
		color: "violet",
		projectCount: 2,
		createdAt: "2026-11-01T00:00:00Z",
	},
	{ id: "tag_ops", name: "ops", color: "pink", projectCount: 0, createdAt: "2026-11-02T00:00:00Z" },
	{ id: "tag_api", name: "api", color: "blue", projectCount: 1, createdAt: "2026-11-03T00:00:00Z" },
] as const;

const PERMS = ["project:read", "project:update"];
const list = { "tag.list": () => ({ items: tags, nextCursor: null }) };

const project = (ids: string[]) => ({
	id: "prj_1",
	name: "Storefront",
	tags: tags.filter((t) => ids.includes(t.id)).map(({ id, name, color }) => ({ id, name, color })),
});

describe("ProjectTagsDialog", () => {
	it("shows the project's tags checked and keeps Save off until the selection changes", async () => {
		renderWithApi(
			<ProjectTagsDialog project={project(["tag_web"])} open onOpenChange={() => undefined} />,
			list,
			PERMS,
		);
		const web = await screen.findByRole("checkbox", { name: /web/ });
		expect(web.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByRole("checkbox", { name: /ops/ }).getAttribute("aria-checked")).toBe(
			"false",
		);
		expect((screen.getByRole("button", { name: "Save tags" }) as HTMLButtonElement).disabled).toBe(
			true,
		);
	});

	it("sends the whole new selection, and reports success by closing", async () => {
		const user = userEvent.setup();
		const onOpenChange = vi.fn();
		const { callsTo } = renderWithApi(
			<ProjectTagsDialog project={project(["tag_web"])} open onOpenChange={onOpenChange} />,
			{
				...list,
				"tag.setProjectTags": () => ({ projectId: "prj_1", tags: [] }),
			},
			PERMS,
		);
		await user.click(await screen.findByRole("checkbox", { name: /ops/ }));
		await user.click(screen.getByRole("checkbox", { name: /web/ }));
		await user.click(screen.getByRole("button", { name: "Save tags" }));
		await waitFor(() => expect(callsTo("tag.setProjectTags")).toHaveLength(1));
		expect(callsTo("tag.setProjectTags")[0]?.input).toEqual({
			projectId: "prj_1",
			tagIds: ["tag_ops"],
		});
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("stops offering more tags once the project is at the limit", async () => {
		const many = Array.from({ length: MAX_TAGS_PER_PROJECT + 1 }, (_, i) => ({
			id: `tag_${i}`,
			name: `tag-${String.fromCharCode(97 + i)}`,
			color: "slate",
			projectCount: 0,
			createdAt: "2026-11-01T00:00:00Z",
		}));
		renderWithApi(
			<ProjectTagsDialog
				project={{
					id: "prj_1",
					name: "Storefront",
					tags: many.slice(0, MAX_TAGS_PER_PROJECT).map(({ id, name }) => ({
						id,
						name,
						color: "slate" as const,
					})),
				}}
				open
				onOpenChange={() => undefined}
			/>,
			{ "tag.list": () => ({ items: many, nextCursor: null }) },
			PERMS,
		);
		const extra = await screen.findByRole("checkbox", { name: /tag-k/ });
		expect((extra as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByText(`${MAX_TAGS_PER_PROJECT} of ${MAX_TAGS_PER_PROJECT}`)).toBeTruthy();
	});

	it("creates a tag in place and selects it", async () => {
		const user = userEvent.setup();
		const created = {
			id: "tag_new",
			name: "billing",
			color: "slate",
			projectCount: 0,
			createdAt: "2026-11-04T00:00:00Z",
		};
		let items: unknown[] = [...tags];
		const { callsTo } = renderWithApi(
			<ProjectTagsDialog project={project([])} open onOpenChange={() => undefined} />,
			{
				"tag.list": () => ({ items, nextCursor: null }),
				"tag.create": () => {
					items = [...items, created];
					return created;
				},
			},
			PERMS,
		);
		await user.click(await screen.findByRole("button", { name: "New tag" }));
		await user.type(screen.getByPlaceholderText("customer-facing"), "billing");
		await user.click(screen.getByRole("button", { name: "Add tag" }));
		await waitFor(() => expect(callsTo("tag.create")).toHaveLength(1));
		expect(callsTo("tag.create")[0]?.input).toMatchObject({ name: "billing" });
		const box = await screen.findByRole("checkbox", { name: /billing/ });
		expect(box.getAttribute("aria-checked")).toBe("true");
	});

	it("refuses a duplicate name before asking the server", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<ProjectTagsDialog project={project([])} open onOpenChange={() => undefined} />,
			list,
			PERMS,
		);
		await user.click(await screen.findByRole("button", { name: "New tag" }));
		await user.type(screen.getByPlaceholderText("customer-facing"), "WEB");
		await user.click(screen.getByRole("button", { name: "Add tag" }));
		expect(await screen.findByText(/already exists/)).toBeTruthy();
		expect(callsTo("tag.create")).toHaveLength(0);
	});
});

describe("ManageTagsDialog", () => {
	it("lists tags with their project counts", async () => {
		renderWithApi(<ManageTagsDialog open onOpenChange={() => undefined} />, list, PERMS);
		expect(await screen.findByText("2 projects")).toBeTruthy();
		expect(screen.getByText("1 project")).toBeTruthy();
		expect(screen.getByText("0 projects")).toBeTruthy();
	});

	it("renames a tag and rejects a clashing name locally", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<ManageTagsDialog open onOpenChange={() => undefined} />,
			{ ...list, "tag.update": () => tags[0] },
			PERMS,
		);
		await user.click(await screen.findByRole("button", { name: "Edit web" }));
		const input = screen.getByPlaceholderText("customer-facing");
		await user.clear(input);
		await user.type(input, "API");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText(/already exists/)).toBeTruthy();
		expect(callsTo("tag.update")).toHaveLength(0);
		await user.clear(input);
		await user.type(input, "frontend");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(callsTo("tag.update")).toHaveLength(1));
		expect(callsTo("tag.update")[0]?.input).toMatchObject({ id: "tag_web", name: "frontend" });
	});

	it("says how many projects lose the tag before deleting it", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<ManageTagsDialog open onOpenChange={() => undefined} />,
			{ ...list, "tag.delete": () => ({ ok: true }) },
			PERMS,
		);
		await user.click(await screen.findByRole("button", { name: "Delete web" }));
		const confirm = await screen.findByRole("alertdialog").catch(() => null);
		const scope = confirm ?? document.body;
		expect(within(scope).getByText(/removed from 2 projects/)).toBeTruthy();
		await user.click(within(scope).getByRole("button", { name: "Delete tag" }));
		await waitFor(() => expect(callsTo("tag.delete")).toHaveLength(1));
		expect(callsTo("tag.delete")[0]?.input).toEqual({ id: "tag_web" });
	});
});
function FilterHarness() {
	const [selected, setSelected] = useState<string[]>([]);
	const all: TagLike[] = tags.map(({ id, name, color }) => ({ id, name, color }));
	return (
		<>
			<TagFilter tags={all} selected={selected} onChange={setSelected} />
			<output data-testid="selected">{selected.join(",")}</output>
		</>
	);
}

describe("TagFilter", () => {
	it("toggles tags and clears the filter", async () => {
		const user = userEvent.setup();
		renderWithApi(<FilterHarness />, {});
		await user.click(screen.getByRole("button", { name: "Filter by tags" }));
		await user.click(await screen.findByRole("checkbox", { name: /api/ }));
		await user.click(screen.getByRole("checkbox", { name: /web/ }));
		expect(screen.getByTestId("selected").textContent).toBe("tag_api,tag_web");
		expect(screen.getByRole("button", { name: "Filter by tags, 2 selected" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Clear filter" }));
		expect(screen.getByTestId("selected").textContent).toBe("");
	});
});
