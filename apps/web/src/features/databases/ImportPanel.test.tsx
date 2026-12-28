import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ImportPanel } from "./ImportPanel";

const grants = ["database:import", "service:update", "service:read"];
const panel = <ImportPanel databaseId="svc_db" databaseName="orders" engine="postgres" />;
const URL = "postgresql://olduser:secret@old.example.com:5432/shop";

const probeOk = {
	source: {
		engine: "postgres",
		version: "16.2",
		sizeBytes: 5 * 1024 * 1024,
		objects: 12,
		objectLabel: "tables",
		detectedBy: "url",
	},
	target: { engine: "postgres", version: "17", databaseName: "orders" },
	compatibility: { ok: true, warnings: [] },
};

const past = {
	id: "dbi_old",
	serviceId: "svc_db",
	status: "succeeded",
	stage: "done",
	source: {
		kind: "server",
		engine: "postgres",
		version: "15.4",
		host: "legacy.example.com",
		port: 5432,
		database: "shop",
	},
	options: { wipe: false, safetyBackup: false, timeoutSec: 3600, tls: "default" },
	safetyBackup: null,
	verification: null,
	error: null,
	startedAt: "2026-11-15T10:00:00.000Z",
	finishedAt: "2026-11-15T10:05:00.000Z",
	elapsedMs: 300_000,
};

const running = {
	...past,
	id: "dbi_run",
	status: "running",
	stage: "import",
	finishedAt: null,
	startedAt: new Date(Date.now() - 65_000).toISOString(),
	elapsedMs: 65_000,
	log: [
		{ id: 1, ts: "2026-11-16T10:00:00.000Z", line: "Copying the data." },
		{ id: 2, ts: "2026-11-16T10:00:01.000Z", line: "pg_dump: dumping contents of table orders" },
	],
};

const verified = {
	...past,
	id: "dbi_done",
	verification: {
		ok: false,
		objectLabel: "tables",
		sourceObjects: 2,
		targetObjects: 2,
		omitted: 0,
		rows: [
			{ name: "public.a", source: 5, target: 5, ok: true },
			{ name: "public.b", source: 7, target: 6, ok: false },
		],
	},
	log: [{ id: 1, ts: "2026-11-15T10:00:00.000Z", line: "The import finished." }],
};

const idle = { "database.importList": () => [], "database.importDump": () => null };

const readyDump = {
	id: "dmp_1",
	status: "ready",
	sizeBytes: 3 * 1024 * 1024,
	format: "pg-custom",
	filename: "shop.dump",
	sha256: "9f2c4e1ab7d0".padEnd(64, "0"),
	expiresAt: "2026-11-17T10:00:00.000Z",
	createdAt: "2026-11-16T10:00:00.000Z",
};

const dumpSource = {
	kind: "dump",
	engine: "postgres",
	filename: "shop.dump",
	format: "pg-custom",
	sizeBytes: 3 * 1024 * 1024,
	sha256: readyDump.sha256,
};

async function testConnection(user: ReturnType<typeof userEvent.setup>) {
	await user.type(await screen.findByLabelText("Connection URL"), URL);
	await user.click(screen.getByRole("button", { name: "Test connection" }));
}

describe("ImportPanel", () => {
	it("explains the missing permission instead of the wizard", async () => {
		renderWithApi(panel, idle, ["service:read"]);
		expect(await screen.findByText("database:import")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
	});

	it("starts with an empty form and a disabled test button", async () => {
		renderWithApi(panel, idle, grants);
		const test = await screen.findByRole("button", { name: "Test connection" });
		expect(test.hasAttribute("disabled")).toBe(true);
		expect(screen.queryByText("2. Options")).toBeNull();
	});

	it("tests the connection from the node and shows what the source is", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{ ...idle, "database.importProbe": () => probeOk },
			grants,
		);
		await testConnection(user);
		const result = await screen.findByTestId("probe-result");
		expect(within(result).getByText("16.2")).toBeTruthy();
		expect(within(result).getByText("5.00 MiB")).toBeTruthy();
		expect(within(result).getByText("12")).toBeTruthy();
		expect(within(result).getByText(/can be imported into PostgreSQL 17/)).toBeTruthy();
		expect(callsTo("database.importProbe")[0]?.input).toEqual({
			id: "svc_db",
			source: { url: URL },
		});
		expect(screen.getByText("2. Options")).toBeTruthy();
	});

	it("shows warnings, and a refusal with its reason and no way to continue", async () => {
		const user = userEvent.setup();
		const refusal = "A MySQL database cannot be imported into a PostgreSQL database.";
		renderWithApi(
			panel,
			{
				...idle,
				"database.importProbe": () => ({
					...probeOk,
					source: { ...probeOk.source, engine: "mysql" },
					compatibility: { ok: false, reason: refusal },
				}),
			},
			grants,
		);
		await testConnection(user);
		expect((await screen.findByText(refusal)).closest("[role=alert]")).toBeTruthy();
		expect(screen.queryByText("2. Options")).toBeNull();
		expect(screen.queryByRole("button", { name: "Start import" })).toBeNull();
	});

	it("shows why a connection test failed", async () => {
		const user = userEvent.setup();
		renderWithApi(
			panel,
			{
				...idle,
				"database.importProbe": () => {
					throw new Error("The connection test failed. Connection refused.");
				},
			},
			grants,
		);
		await testConnection(user);
		expect(await screen.findByText(/Connection refused/)).toBeTruthy();
	});

	it("keeps emptying the target off, with the safety backup on, until the database name is typed", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{
				...idle,
				"database.importProbe": () => probeOk,
				"database.importStart": () => ({ id: "dbi_run" }),
				"database.importStatus": () => running,
			},
			grants,
		);
		await testConnection(user);
		const wipe = await screen.findByRole("checkbox", { name: "Empty the target first" });
		expect(wipe.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByRole("button", { name: "Start import" }).hasAttribute("disabled")).toBe(
			false,
		);
		await user.click(wipe);
		const backup = screen.getByRole("checkbox", { name: "Back up the target first" });
		expect(backup.getAttribute("aria-checked")).toBe("true");
		const go = screen.getByRole("button", { name: "Empty the target and import" });
		expect(go.hasAttribute("disabled")).toBe(true);
		await user.type(screen.getByLabelText("Type orders to confirm"), "orde");
		expect(go.hasAttribute("disabled")).toBe(true);
		await user.type(screen.getByLabelText("Type orders to confirm"), "rs");
		expect(go.hasAttribute("disabled")).toBe(false);
		await user.click(go);
		await waitFor(() => expect(callsTo("database.importStart")).toHaveLength(1));
		expect(callsTo("database.importStart")[0]?.input).toMatchObject({
			id: "svc_db",
			wipe: true,
			safetyBackup: true,
			confirmDatabaseName: "orders",
		});
		expect(await screen.findByTestId("import-progress")).toBeTruthy();
	});

	it("shows a running import with its status, elapsed time and streamed log, and cancels it", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{
				"database.importList": () => [running],
				"database.importStatus": () => running,
				"database.importCancel": () => ({ id: "dbi_run", canceling: true }),
			},
			grants,
		);
		const progress = await screen.findByTestId("import-progress");
		expect(within(progress).getByText("Running")).toBeTruthy();
		expect(within(progress).getByText("Copying the data")).toBeTruthy();
		expect(within(progress).getByTestId("elapsed").textContent).toMatch(/^1m 0\ds$/);
		const log = await screen.findByRole("log", { name: "Import log" });
		expect(log.textContent).toContain("pg_dump: dumping contents of table orders");
		await user.click(screen.getByRole("button", { name: "Cancel import" }));
		await waitFor(() => expect(callsTo("database.importCancel")).toHaveLength(1));
		expect(callsTo("database.importCancel")[0]?.input).toEqual({ id: "dbi_run" });
	});

	it("highlights mismatches in the verification table of a finished import", async () => {
		const user = userEvent.setup();
		renderWithApi(
			panel,
			{
				"database.importList": () => [{ ...past, id: "dbi_done" }],
				"database.importStatus": () => verified,
			},
			grants,
		);
		await user.click(await screen.findByRole("button", { name: "View" }));
		const table = await screen.findByTestId("verification");
		expect(within(table).getByText(/The two sides differ/)).toBeTruthy();
		const rows = within(table).getAllByRole("row").slice(1);
		expect(rows.map((r) => r.getAttribute("data-ok"))).toEqual(["true", "false"]);
		expect(within(rows[1] as HTMLElement).getByText("Mismatch")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("Match")).toBeTruthy();
	});

	it("lists past imports", async () => {
		renderWithApi(panel, { "database.importList": () => [past] }, grants);
		const list = await screen.findByRole("list", { name: "Past imports" });
		expect(within(list).getByText(/PostgreSQL 15.4 from legacy.example.com/)).toBeTruthy();
		expect(within(list).getByText("Finished")).toBeTruthy();
	});

	it("shows a failed import's error and the safety backup", async () => {
		const user = userEvent.setup();
		renderWithApi(
			panel,
			{
				"database.importList": () => [{ ...past, status: "failed" }],
				"database.importStatus": () => ({
					...past,
					status: "failed",
					error: "The copy failed (exit code 3). The target had been emptied first.",
					safetyBackup: { nodeId: "n", volume: "wcws-import-x", path: "/work/safety-backup.dump" },
					log: [],
				}),
			},
			grants,
		);
		await user.click(await screen.findByRole("button", { name: "View" }));
		expect(await screen.findByText(/The copy failed/)).toBeTruthy();
		expect(screen.getByText("/work/safety-backup.dump")).toBeTruthy();
	});

	it("offers no dump file for Redis, which is imported from a running server only", async () => {
		renderWithApi(
			<ImportPanel databaseId="svc_db" databaseName="0" engine="redis" />,
			idle,
			grants,
		);
		expect(await screen.findByRole("button", { name: "Test connection" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "From a dump file" })).toBeNull();
	});

	it("hands out the upload command once and waits for the dump to arrive", async () => {
		const user = userEvent.setup();
		let dump: unknown = null;
		const { callsTo } = renderWithApi(
			panel,
			{
				...idle,
				"database.importDump": () => dump,
				"database.importDumpCreate": () => {
					dump = { ...readyDump, status: "uploading", sizeBytes: 2048, format: null, sha256: null };
					return {
						dump,
						token: "tok_abc",
						uploadUrl: "https://berth.example.com/api/database-dumps/dmp_1",
						scriptUrl: "https://berth.example.com/api/database-dumps/upload.sh",
						partBytes: 1024,
						maxBytes: 4096,
					};
				},
			},
			grants,
		);
		await user.click(await screen.findByRole("button", { name: "From a dump file" }));
		expect(screen.queryByRole("button", { name: "Test connection" })).toBeNull();
		await user.click(await screen.findByRole("button", { name: "Get the upload command" }));
		const commands = await screen.findByTestId("upload-commands");
		expect(commands.textContent).toContain(
			"BERTH_UPLOAD_TOKEN=tok_abc sh berth-upload.sh https://berth.example.com/api/database-dumps/dmp_1",
		);
		expect(screen.getByRole("status").textContent).toBe(
			"Waiting for the upload. 2.00 KiB received so far.",
		);
		expect(callsTo("database.importDumpCreate")[0]?.input).toEqual({ id: "svc_db" });
		expect(screen.queryByText("2. Options")).toBeNull();
	});

	it("shows a complete dump with the options, and starts the import from it", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			panel,
			{
				...idle,
				"database.importDump": () => readyDump,
				"database.importDumpStart": () => ({ id: "dbi_run" }),
				"database.importStatus": () => ({ ...running, stage: "check", source: dumpSource }),
			},
			grants,
		);
		const facts = await screen.findByTestId("dump-ready");
		expect(within(facts).getByText("shop.dump")).toBeTruthy();
		expect(within(facts).getByText("pg_dump custom format")).toBeTruthy();
		expect(within(facts).getByText("3.00 MiB")).toBeTruthy();
		expect(within(facts).getByText("9f2c4e1ab7d0")).toBeTruthy();
		expect(screen.getByText("2. Options")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Start import" }));
		await waitFor(() => expect(callsTo("database.importDumpStart")).toHaveLength(1));
		expect(callsTo("database.importDumpStart")[0]?.input).toEqual({
			id: "svc_db",
			dumpId: "dmp_1",
			wipe: false,
			safetyBackup: true,
			timeoutSec: 3600,
		});
		const progress = await screen.findByTestId("import-progress");
		expect(within(progress).getByText("Fetching and checking the dump file")).toBeTruthy();
		expect(within(progress).getByText("From the dump file shop.dump (3.00 MiB)")).toBeTruthy();
	});

	it("discards a dump and goes back to asking for one", async () => {
		const user = userEvent.setup();
		let dump: unknown = readyDump;
		renderWithApi(
			panel,
			{
				...idle,
				"database.importDump": () => dump,
				"database.importDumpDelete": () => {
					dump = null;
					return { ok: true };
				},
			},
			grants,
		);
		await user.click(await screen.findByRole("button", { name: "Discard" }));
		expect(await screen.findByRole("button", { name: "Get the upload command" })).toBeTruthy();
		expect(screen.getByLabelText("Dump file")).toBeTruthy();
		expect(screen.queryByText("2. Options")).toBeNull();
	});

	it("lists what arrived in the target after a dump import, with nothing to compare against", async () => {
		const user = userEvent.setup();
		const fromDump = { ...past, id: "dbi_dump", source: dumpSource };
		renderWithApi(
			panel,
			{
				...idle,
				"database.importList": () => [fromDump],
				"database.importStatus": () => ({
					...fromDump,
					verification: {
						ok: true,
						objectLabel: "tables",
						sourceObjects: null,
						targetObjects: 2,
						omitted: 0,
						rows: [
							{ name: "public.a", source: null, target: 5, ok: true },
							{ name: "public.b", source: null, target: 7, ok: true },
						],
					},
					log: [],
				}),
			},
			grants,
		);
		const list = await screen.findByRole("list", { name: "Past imports" });
		expect(within(list).getByText("PostgreSQL dump file shop.dump")).toBeTruthy();
		await user.click(within(list).getByRole("button", { name: "View" }));
		const table = await screen.findByTestId("verification");
		expect(within(table).getByText("2 tables arrived in the target.")).toBeTruthy();
		expect(
			within(table)
				.getAllByRole("columnheader")
				.map((h) => h.textContent),
		).toEqual(["Name", "In the target"]);
		const cells = within(table)
			.getAllByRole("row")
			.slice(1)
			.map((r) =>
				within(r)
					.getAllByRole("cell")
					.map((c) => c.textContent),
			);
		expect(cells).toEqual([
			["public.a", "5"],
			["public.b", "7"],
		]);
	});
});
