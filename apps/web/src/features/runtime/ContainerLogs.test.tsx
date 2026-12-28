import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ContainerLogs } from "./ContainerLogs";

const container = (over: Record<string, unknown>) => ({
	id: "a".repeat(64),
	name: "web-1",
	state: "running",
	status: "Up 4 days",
	createdAt: "2026-11-12T10:00:00.000Z",
	replica: 0,
	group: "current",
	...over,
});

const LINES = [
	"2026-11-16T17:18:13.123Z INFO listening on :80",
	"2026-11-16T17:18:14.000Z ERROR database unreachable",
	"2026-11-16T17:18:14.100Z     at connect (/app/db.js:1:1)",
	"2026-11-16T17:18:15.000Z WARN retrying database",
	"",
].join("\n");

function render(containers: unknown[] = [container({})], supported = true) {
	return renderWithApi(
		<ContainerLogs serviceId="svc_1" serviceName="web" />,
		{
			"service.containers": () => ({ containers, supported }),
			"service.logs": () => ({ channel: "stdout", data: LINES, seq: 0 }),
		},
		["logs:read"],
	);
}

// jsdom has no layout: give the scroll area and every row a size so the virtualizer renders rows at all.
const sizes: Record<string, number> = {
	clientHeight: 400,
	clientWidth: 800,
	offsetHeight: 28,
	offsetWidth: 800,
};
const originals = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
	localStorage.clear();
	for (const [name, value] of Object.entries(sizes)) {
		originals.set(name, Object.getOwnPropertyDescriptor(Element.prototype, name));
		Object.defineProperty(Element.prototype, name, { configurable: true, get: () => value });
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const [name, desc] of originals) {
		if (desc) Object.defineProperty(Element.prototype, name, desc);
		else Reflect.deleteProperty(Element.prototype, name);
	}
	originals.clear();
});

describe("ContainerLogs", () => {
	it("shows one row per event with a level pill, keeping the stack frame with its error", async () => {
		render();
		expect(await screen.findByText("INFO listening on :80")).toBeTruthy();
		expect(document.querySelectorAll("time")).toHaveLength(3);
		expect(screen.getAllByText("error").length).toBeGreaterThan(0);
		expect(document.body.textContent).toContain("at connect (/app/db.js:1:1)");
	});

	it("lists every container with its short id, state and uptime, previous one included", async () => {
		const user = userEvent.setup();
		render([
			container({}),
			container({ id: "b".repeat(64), name: "web-2", replica: 1 }),
			container({
				id: "c".repeat(64),
				name: "web-1-old",
				state: "exited",
				status: "Exited (0) 2 hours ago",
				group: "previous",
			}),
		]);
		await screen.findByText("INFO listening on :80");
		await waitFor(() =>
			expect(
				(
					screen.getByRole("combobox", {
						name: "Select a container to view logs",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false),
		);
		await user.click(screen.getByRole("combobox", { name: "Select a container to view logs" }));
		const list = await screen.findByRole("listbox");
		const options = within(list).getAllByRole("option");
		expect(options).toHaveLength(4);
		expect(options[0]?.textContent).toContain("All containers, merged");
		expect(options[1]?.textContent).toContain("web-1 (aaaaaaaaaaaa)");
		expect(options[1]?.textContent).toContain("running");
		expect(options[1]?.textContent).toContain("Up 4 days");
		expect(options[3]?.textContent).toContain("web-1-old (cccccccccccc)");
		expect(options[3]?.textContent).toContain("previous");
		expect(options[3]?.textContent).toContain("exited");
	});

	it("offers only all containers when the agent cannot list them", async () => {
		const user = userEvent.setup();
		render([], false);
		await screen.findByText("INFO listening on :80");
		await waitFor(() =>
			expect(
				(
					screen.getByRole("combobox", {
						name: "Select a container to view logs",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false),
		);
		await user.click(screen.getByRole("combobox", { name: "Select a container to view logs" }));
		expect(within(await screen.findByRole("listbox")).getAllByRole("option")).toHaveLength(1);
	});

	it("filters by search with a match count and marks the matches", async () => {
		const user = userEvent.setup();
		render();
		await screen.findByText("INFO listening on :80");
		await user.type(screen.getByRole("searchbox", { name: "Search logs" }), "DATABASE");
		expect(await screen.findByText("2 matches")).toBeTruthy();
		expect(document.querySelectorAll("mark")).toHaveLength(2);
		expect(screen.queryByText("INFO listening on :80")).toBeNull();
	});

	it("remembers the raw choice and draws plain text without pills or times", async () => {
		const user = userEvent.setup();
		const first = render();
		await screen.findByText("INFO listening on :80");
		await user.click(screen.getByRole("switch", { name: "Raw" }));
		expect(localStorage.getItem("berth.logs.raw")).toBe("1");
		await waitFor(() => expect(document.querySelectorAll("time")).toHaveLength(0));
		first.unmount();
		render();
		const again = await screen.findByRole("switch", { name: "Raw" });
		expect(again.getAttribute("aria-checked")).toBe("true");
		await screen.findByText("INFO listening on :80");
		expect(document.querySelectorAll("time")).toHaveLength(0);
	});

	it("pauses and resumes", async () => {
		const user = userEvent.setup();
		render();
		await screen.findByText("INFO listening on :80");
		await user.click(screen.getByRole("button", { name: "Pause" }));
		expect(screen.getByRole("button", { name: "Resume" }).getAttribute("aria-pressed")).toBe(
			"true",
		);
		await user.click(screen.getByRole("button", { name: "Resume" }));
		expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
	});

	it("copies the visible rows as plain text with times and levels", async () => {
		const user = userEvent.setup();
		const write = vi.fn(async () => undefined);
		vi.spyOn(navigator.clipboard, "writeText").mockImplementation(write);
		render();
		await screen.findByText("INFO listening on :80");
		await user.click(screen.getByRole("button", { name: "Copy" }));
		await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
		const text = String((write.mock.calls[0] as unknown[])[0]);
		expect(text).toContain("2026-11-16T17:18:13.123Z [info] INFO listening on :80");
		expect(text).toContain("[error] ERROR database unreachable\n    at connect (/app/db.js:1:1)");
	});

	it("downloads the visible rows under a name with the service, container and time", async () => {
		const user = userEvent.setup();
		const blobs: Blob[] = [];
		URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
			blobs.push(blob as Blob);
			return "blob:log";
		});
		URL.revokeObjectURL = vi.fn();
		const names: string[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			names.push(this.download);
		});
		render();
		await screen.findByText("INFO listening on :80");
		await user.type(screen.getByRole("searchbox", { name: "Search logs" }), "warn");
		await screen.findByText("1 match");
		await user.click(screen.getByRole("button", { name: "Download logs" }));
		expect(names[0]).toMatch(/^web-all-\d{8}-\d{6}\.log$/);
		const text = await new Promise<string>((resolve) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result));
			reader.readAsText(blobs[0] as Blob);
		});
		expect(text).toContain("[warning] WARN retrying database");
		expect(text).not.toContain("listening");
	});
});

describe("Clear logs", () => {
	const marker = { clearedAt: "2026-11-16T14:41:00.000Z", clearedBy: "Ada Lovelace" };
	const markers = { service: marker, containers: [] };

	function renderWith(permissions: readonly string[], state: unknown = markers) {
		return renderWithApi(
			<ContainerLogs serviceId="svc_1" serviceName="web" />,
			{
				"service.containers": () => ({ containers: [container({})], supported: true }),
				"service.logs": () => ({ channel: "stdout", data: LINES, seq: 0 }),
				"service.logsClearState": () => state,
				"service.clearLogs": () => ({ clearedAt: "2026-11-16T15:00:00.000Z" }),
			},
			permissions,
		);
	}

	const lastLogsInput = (view: { callsTo: (path: string) => { input: unknown }[] }) =>
		view.callsTo("service.logs").at(-1)?.input;

	it("shows who cleared and when, with a switch to see the cleared lines for this view only", async () => {
		const user = userEvent.setup();
		const view = renderWith(["logs:read"]);
		expect(await screen.findByText(/were cleared by/)).toBeTruthy();
		expect(document.body.textContent).toContain("Ada Lovelace");
		expect(lastLogsInput(view)).not.toHaveProperty("includeCleared");
		await user.click(screen.getByRole("button", { name: "Show cleared logs" }));
		await waitFor(() => expect(lastLogsInput(view)).toMatchObject({ includeCleared: true }));
		await user.click(await screen.findByRole("button", { name: "Hide cleared logs" }));
		await waitFor(() => expect(lastLogsInput(view)).not.toHaveProperty("includeCleared"));
	});

	it("shows the banner but no Clear logs button to someone who cannot update the service", async () => {
		renderWith(["logs:read", "service:read"]);
		expect(await screen.findByText(/were cleared by/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Clear logs" })).toBeNull();
	});

	it("shows no banner when nothing was cleared", async () => {
		renderWith(["logs:read"], { service: null, containers: [] });
		await screen.findByText("INFO listening on :80");
		expect(screen.queryByText(/were cleared by/)).toBeNull();
	});

	it("asks before clearing, says what it does, and does nothing on Cancel", async () => {
		const user = userEvent.setup();
		const view = renderWith(["logs:read", "service:update"]);
		await screen.findByText("INFO listening on :80");
		await user.click(screen.getByRole("button", { name: "Clear logs" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Clear the logs for everyone?")).toBeTruthy();
		expect(dialog.textContent).toContain(
			"Older lines are hidden from this view and from other people. The raw container log is not deleted until the container is replaced.",
		);
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(view.callsTo("service.clearLogs")).toHaveLength(0);
	});

	it("clears for everyone on confirm, then reloads the stream and the markers", async () => {
		const user = userEvent.setup();
		const view = renderWith(["logs:read", "service:update"]);
		await screen.findByText("INFO listening on :80");
		const streams = view.callsTo("service.logs").length;
		const states = view.callsTo("service.logsClearState").length;
		await user.click(screen.getByRole("button", { name: "Clear logs" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Clear logs" }));
		await waitFor(() => expect(view.callsTo("service.clearLogs")).toHaveLength(1));
		expect(view.callsTo("service.clearLogs")[0]?.input).toEqual({ id: "svc_1" });
		await waitFor(() => expect(view.callsTo("service.logs").length).toBeGreaterThan(streams));
		await waitFor(() =>
			expect(view.callsTo("service.logsClearState").length).toBeGreaterThan(states),
		);
	});

	it("clears only the chosen container when one is chosen", async () => {
		const user = userEvent.setup();
		const view = renderWith(["logs:read", "service:update"]);
		await screen.findByText("INFO listening on :80");
		const picker = screen.getByRole("combobox", { name: "Select a container to view logs" });
		await waitFor(() => expect((picker as HTMLButtonElement).disabled).toBe(false));
		await user.click(picker);
		await user.click(await screen.findByRole("option", { name: /web-1/ }));
		await user.click(screen.getByRole("button", { name: "Clear logs" }));
		await user.click(
			within(await screen.findByRole("dialog")).getByRole("button", { name: "Clear logs" }),
		);
		await waitFor(() => expect(view.callsTo("service.clearLogs")).toHaveLength(1));
		expect(view.callsTo("service.clearLogs")[0]?.input).toEqual({
			id: "svc_1",
			containerId: "a".repeat(64),
		});
	});

	it("no longer has a button that only empties the page", async () => {
		renderWith(["logs:read", "service:update"]);
		await screen.findByText("INFO listening on :80");
		expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
	});
});
