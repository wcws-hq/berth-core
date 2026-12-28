import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { AddNodeDialog } from "./AddNodeDialog";

describe("Add server dialog", () => {
	it("tells a new user that apps already run on the same server, and when another server is for", async () => {
		renderWithApi(<AddNodeDialog open onOpenChange={() => undefined} />, {}, ["node:create"]);
		const note = await screen.findByTestId("single-server-note");
		expect(note.textContent).toMatch(/same server as Berth/);
		expect(note.textContent).toMatch(/This server/);
		expect(note.textContent).toMatch(/different machine/);
		// No dash characters in the copy.
		expect(note.textContent).not.toMatch(/[\u2013\u2014]/);
	});
});
