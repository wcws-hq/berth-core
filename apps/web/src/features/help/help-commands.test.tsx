import { describe, expect, it, vi } from "vitest";
import { filterCommands } from "@/ui/command-palette-model";
import { buildLibrary } from "./guide-library";
import { buildHelpCommands } from "./help-commands";

const library = buildLibrary(
	{
		"../../../../../docs/help/apps/domains-and-https.md":
			"---\ntitle: Add a domain\nsummary: Point a name at your app.\norder: 10\ntags: [dns, https]\naudience: beginner\n---\nBody",
		"../../../../../docs/help/operate/audit-log.md":
			"---\ntitle: Read the audit log\nsummary: See who did what.\norder: 10\ntags: [security]\naudience: beginner\n---\nBody",
	},
	"X",
);

describe("buildHelpCommands", () => {
	it("makes one palette entry per guide in the Help group", () => {
		const commands = buildHelpCommands(library.guides, vi.fn());
		expect(commands.map((c) => [c.id, c.label, c.group, c.hint])).toEqual([
			["help:apps/domains-and-https", "Add a domain", "Help", "Apps"],
			["help:operate/audit-log", "Read the audit log", "Help", "Operate"],
		]);
	});

	it("opens the guide route when run", () => {
		const open = vi.fn();
		buildHelpCommands(library.guides, open)[1]?.perform();
		expect(open).toHaveBeenCalledWith("/help/operate/audit-log");
	});

	it("is found by tag and by summary words", () => {
		const commands = buildHelpCommands(library.guides, vi.fn());
		expect(filterCommands(commands, "https")[0]?.hits[0]?.command.label).toBe("Add a domain");
		expect(filterCommands(commands, "who did")[0]?.hits[0]?.command.label).toBe(
			"Read the audit log",
		);
	});
});
