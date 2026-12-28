import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { EditorProvider, IssuesProvider } from "../form-kit";
import { groupIssues } from "../issues";
import { defaultSpecForm, newKv, type SpecForm } from "../spec-form";
import { EnvironmentSection } from "./EnvironmentSection";

vi.mock("@/features/secrets/SecretPicker", () => ({ SecretPicker: () => null }));
vi.mock("./LinkedDatabases", () => ({ LinkedDatabases: () => null }));
vi.mock("./BuildArgSecrets", () => ({ BuildArgSecrets: () => null }));
vi.mock("./DotenvImportDialog", () => ({ DotenvImportDialog: () => null }));

const editor = {
	environmentId: "env_1",
	nodes: { options: [], loading: false, error: null, available: true },
	readOnly: false,
	canCreateSecret: true,
	serviceName: "storefront-api",
};

function Harness({ rows }: { rows: Array<[string, string]> }) {
	const [form, setForm] = useState<SpecForm>({
		...defaultSpecForm("nod_dev"),
		env: rows.map(([key, value]) => ({ ...newKv(), key, value })),
	});
	return (
		<TooltipProvider>
			<IssuesProvider value={groupIssues([])}>
				<EditorProvider value={editor}>
					<EnvironmentSection form={form} onChange={setForm} />
				</EditorProvider>
			</IssuesProvider>
		</TooltipProvider>
	);
}

describe("EnvironmentSection secret-looking values", () => {
	it("hides a password value until Show is pressed, and says to bind a secret", () => {
		render(<Harness rows={[["DB_PASSWORD", "hunter2"]]} />);
		const value = screen.getByLabelText("Variable 1 value") as HTMLInputElement;
		expect(value.type).toBe("password");
		expect(screen.getByText(/looks like a secret/i)).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Show" }));
		expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).type).toBe("text");
		fireEvent.click(screen.getByRole("button", { name: "Hide" }));
		expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).type).toBe("password");
	});

	it("leaves an ordinary variable readable and offers no toggle", () => {
		render(<Harness rows={[["LOG_LEVEL", "info"]]} />);
		expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).type).toBe("text");
		expect(screen.queryByRole("button", { name: "Show" })).toBeNull();
		expect(screen.queryByText(/looks like a secret/i)).toBeNull();
	});

	it("masks a value the moment its name starts to look like a secret", () => {
		render(<Harness rows={[["TOKE", "abc"]]} />);
		expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).type).toBe("text");
		fireEvent.change(screen.getByLabelText("Variable 1 name"), { target: { value: "TOKEN" } });
		expect((screen.getByLabelText("Variable 1 value") as HTMLInputElement).type).toBe("password");
	});
});
