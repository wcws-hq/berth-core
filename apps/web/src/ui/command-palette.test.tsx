import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CommandPalette } from "./command-palette";
import { type Command, filterCommands, flattenHits } from "./command-palette-model";

const go = vi.fn();
const COMMANDS: Command[] = [
	{
		id: "go:projects",
		label: "Projects",
		group: "Go to",
		keywords: ["services", "apps"],
		perform: () => go("projects"),
	},
	{
		id: "go:deployments",
		label: "Deployments",
		group: "Go to",
		keywords: ["releases", "rollback"],
		perform: () => go("deployments"),
	},
	{
		id: "go:nodes",
		label: "Servers and Clusters",
		group: "Go to",
		keywords: ["docker", "kubernetes"],
		perform: () => go("nodes"),
	},
	{
		id: "act:signout",
		label: "Sign out",
		group: "Actions",
		keywords: ["logout"],
		perform: () => go("signout"),
	},
	{
		id: "act:sidebar",
		label: "Toggle sidebar",
		group: "Actions",
		shortcut: "\u2318B",
		perform: () => go("sidebar"),
	},
];

describe("filterCommands", () => {
	it("returns every command grouped in original order for an empty query", () => {
		const groups = filterCommands(COMMANDS, "");
		expect(groups.map((g) => g.group)).toEqual(["Go to", "Actions"]);
		expect(flattenHits(groups)).toHaveLength(5);
	});

	it("matches by label, case-insensitively", () => {
		const hits = flattenHits(filterCommands(COMMANDS, "DEPLOY"));
		expect(hits.map((h) => h.command.id)).toEqual(["go:deployments"]);
	});

	it("matches by keyword", () => {
		expect(flattenHits(filterCommands(COMMANDS, "kubernetes")).map((h) => h.command.id)).toEqual([
			"go:nodes",
		]);
		expect(flattenHits(filterCommands(COMMANDS, "logout")).map((h) => h.command.id)).toEqual([
			"act:signout",
		]);
	});

	it("matches by group name", () => {
		expect(flattenHits(filterCommands(COMMANDS, "actions")).map((h) => h.command.id)).toEqual([
			"act:signout",
			"act:sidebar",
		]);
	});

	it("ranks a label hit above a keyword-only hit within a group", () => {
		const items: Command[] = [
			{
				id: "a",
				label: "Backups",
				group: "G",
				keywords: ["deploy history"],
				perform: () => undefined,
			},
			{ id: "b", label: "Deploy service", group: "G", perform: () => undefined },
		];
		expect(flattenHits(filterCommands(items, "deploy")).map((h) => h.command.id)).toEqual([
			"b",
			"a",
		]);
	});

	it("omits groups with no hits and returns nothing for an unknown query", () => {
		expect(filterCommands(COMMANDS, "sign").map((g) => g.group)).toEqual(["Actions"]);
		expect(filterCommands(COMMANDS, "zzzz")).toEqual([]);
	});

	it("reports highlight positions on the label", () => {
		const [hit] = flattenHits(filterCommands(COMMANDS, "proj"));
		expect(hit?.indices).toEqual([0, 1, 2, 3]);
	});
});

function Harness() {
	const [open, setOpen] = useState(true);
	return <CommandPalette open={open} onOpenChange={setOpen} commands={COMMANDS} />;
}

describe("CommandPalette", () => {
	it("lists groups and commands when opened", () => {
		render(<Harness />);
		expect(screen.getByRole("combobox", { name: "Search commands" })).toBeTruthy();
		expect(screen.getAllByRole("option")).toHaveLength(5);
		expect(screen.getByRole("group", { name: "Actions" })).toBeTruthy();
	});

	it("filters as the user types and runs the highlighted command on Enter", async () => {
		go.mockReset();
		const user = userEvent.setup();
		render(<Harness />);
		await user.type(screen.getByRole("combobox", { name: "Search commands" }), "roll");
		const options = screen.getAllByRole("option");
		expect(options).toHaveLength(1);
		expect(within(options[0] as HTMLElement).getByText(/Deployments/)).toBeTruthy();
		await user.keyboard("{Enter}");
		expect(go).toHaveBeenCalledWith("deployments");
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it("moves the active option with the arrow keys and wraps", async () => {
		go.mockReset();
		const user = userEvent.setup();
		render(<Harness />);
		const input = screen.getByRole("combobox", { name: "Search commands" });
		expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
		await user.type(input, "{ArrowUp}");
		expect(screen.getAllByRole("option")[4]?.getAttribute("aria-selected")).toBe("true");
		await user.type(input, "{ArrowDown}{ArrowDown}");
		expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
		await user.keyboard("{Enter}");
		expect(go).toHaveBeenCalledWith("deployments");
	});

	it("shows an empty message when nothing matches and does nothing on Enter", async () => {
		go.mockReset();
		const user = userEvent.setup();
		render(<Harness />);
		await user.type(screen.getByRole("combobox", { name: "Search commands" }), "zzzz");
		expect(screen.queryAllByRole("option")).toHaveLength(0);
		expect(screen.getByText(/nothing matches/i)).toBeTruthy();
		await user.keyboard("{Enter}");
		expect(go).not.toHaveBeenCalled();
	});

	it("runs a command on click and closes", async () => {
		go.mockReset();
		const user = userEvent.setup();
		render(<Harness />);
		await user.click(screen.getByRole("option", { name: /Sign out/ }));
		expect(go).toHaveBeenCalledWith("signout");
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it("closes on Escape without running anything", async () => {
		go.mockReset();
		const user = userEvent.setup();
		render(<Harness />);
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("combobox")).toBeNull();
		expect(go).not.toHaveBeenCalled();
	});
});
