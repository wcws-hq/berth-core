import { render as renderBare, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "@/ui/tooltip";
import { renderWithApi } from "../../../test/trpc-harness";
import { DatabasePicker } from "./DatabasePicker";
import { DomainPicker, dnsRecordFor } from "./DomainPicker";
import { EnvEditor } from "./EnvEditor";
import type { EnvRow } from "./env-input";
import type { DatabaseChoice, DomainChoice } from "./guided-model";
import { NewCards } from "./NewChooser";

const render = (ui: ReactElement) => renderBare(<TooltipProvider>{ui}</TooltipProvider>);

const generated = { host: "app.93-184-216-34.sslip.io", source: "server-address" as const };

describe("NewCards", () => {
	it("shows the four choices as links", async () => {
		renderWithApi(<NewCards />, {}, ["service:create", "template:deploy"]);
		const names = ["App from a Git repository", "App from a Docker image", "Database", "Template"];
		for (const n of names)
			expect(await screen.findByRole("link", { name: new RegExp(n) })).toBeTruthy();
		expect(screen.getByRole("link", { name: /Git repository/ }).getAttribute("href")).toBe(
			"/new/git",
		);
		expect(screen.getByRole("link", { name: /^Template/ }).getAttribute("href")).toBe("/templates");
	});

	it("carries the project and environment and disables what the caller cannot do", async () => {
		renderWithApi(<NewCards target={{ projectId: "p1", environmentId: "e1" }} />, {}, [
			"service:create",
		]);
		expect((await screen.findByRole("link", { name: /Database/ })).getAttribute("href")).toBe(
			"/new/database?project=p1&env=e1",
		);
		await waitFor(() => expect(screen.queryByRole("link", { name: /^Template/ })).toBeNull());
		expect(screen.getByText(/You need permission to deploy templates/)).toBeTruthy();
	});
});

function Env({ initial = [] as EnvRow[] }) {
	const [rows, setRows] = useState(initial);
	return <EnvEditor rows={rows} onChange={setRows} issues={[]} />;
}

describe("EnvEditor", () => {
	it("adds a pasted .env file and locks sensitive names", async () => {
		const user = userEvent.setup();
		render(<Env />);
		const box = screen.getByLabelText("Paste a .env file or KEY=value lines");
		await user.click(box);
		await user.paste('# c\nexport LOG_LEVEL=info\nSTRIPE_SECRET_KEY="sk_live"\n');
		expect(screen.getByRole("status").textContent).toContain("Added 2 variables");
		expect(screen.getByRole("status").textContent).toContain("1 will be kept as a secret");
		const lock = screen.getByRole("button", { name: /STRIPE_SECRET_KEY is a secret/ });
		expect(lock.getAttribute("aria-pressed")).toBe("true");
		const secretValue = screen.getByLabelText("Variable 2 value") as HTMLInputElement;
		expect(secretValue.type).toBe("password");
		await user.click(lock);
		expect((screen.getByLabelText("Variable 2 value") as HTMLInputElement).type).toBe("text");
	});
});

function Db({ initial }: { initial: DatabaseChoice }) {
	const [choice, setChoice] = useState(initial);
	return <DatabasePicker choice={choice} onChange={setChoice} appName="shop" problems={{}} />;
}

describe("DatabasePicker", () => {
	it("creates a choice with the engine's default variable, which can be renamed", async () => {
		const user = userEvent.setup();
		render(<Db initial={{ kind: "none" }} />);
		await user.click(screen.getByRole("radio", { name: "Redis" }));
		expect((screen.getByLabelText("Variable your app reads") as HTMLInputElement).value).toBe(
			"REDIS_URL",
		);
		expect((screen.getByLabelText("Database name") as HTMLInputElement).value).toBe("shop-db");
		await user.clear(screen.getByLabelText("Variable your app reads"));
		await user.type(screen.getByLabelText("Variable your app reads"), "CACHE_URL");
		expect((screen.getByLabelText("Variable your app reads") as HTMLInputElement).value).toBe(
			"CACHE_URL",
		);
		await user.click(screen.getByRole("radio", { name: "None" }));
		expect(screen.queryByLabelText("Database name")).toBeNull();
	});

	it("shows an existing database as a chip that can be removed", async () => {
		const user = userEvent.setup();
		render(
			<Db initial={{ kind: "existing", engine: "postgres", name: "main-db", linkEnv: null }} />,
		);
		expect(screen.getByText("main-db")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Do not connect a database" }));
		expect(screen.getByRole("radio", { name: "None" })).toBeTruthy();
	});
});

function Domain({ g, ip }: { g: typeof generated | null; ip: string | null }) {
	const [choice, setChoice] = useState<DomainChoice>({ mode: "generated" });
	return (
		<DomainPicker
			choice={choice}
			onChange={setChoice}
			generated={g}
			serverAddress={ip}
			error={undefined}
		/>
	);
}

describe("DomainPicker", () => {
	it("offers the free address when one exists", () => {
		render(<Domain g={generated} ip="93.184.216.34" />);
		expect(screen.getByRole("radio", { name: "Free address" })).toBeTruthy();
		expect(screen.getByText(generated.host)).toBeTruthy();
	});

	it("never offers a free address without one", () => {
		render(<Domain g={null} ip={null} />);
		expect(screen.queryByRole("radio", { name: "Free address" })).toBeNull();
		expect(screen.getByText(/does not know it yet/)).toBeTruthy();
	});

	it("shows the exact DNS record for your own domain", async () => {
		const user = userEvent.setup();
		render(<Domain g={generated} ip="93.184.216.34" />);
		await user.click(screen.getByRole("radio", { name: "My own domain" }));
		await user.type(screen.getByLabelText(/Your domain/), "app.example.com");
		const record = screen.getByRole("region", { name: "DNS record to create" });
		expect(record.textContent).toContain("A");
		expect(record.textContent).toContain("app.example.com");
		expect(record.textContent).toContain("93.184.216.34");
		expect(dnsRecordFor("x.com", null).known).toBe(false);
		expect(dnsRecordFor("x.com", "2606:4700::1").type).toBe("AAAA");
	});
});
