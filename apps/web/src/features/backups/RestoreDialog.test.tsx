import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { RestoreDialog } from "./RestoreDialog";

const run = {
	id: "brn_1",
	kind: "database",
	serviceName: "orders-db",
	volumeName: null,
	serviceStopped: null,
	startedAt: "2026-03-10T02:30:00.000Z",
	sizeBytes: 5_242_880,
} as const;

const volumeRun = {
	...run,
	id: "brn_2",
	kind: "volume",
	serviceName: "shop",
	volumeName: "uploads",
} as const;

describe("RestoreDialog", () => {
	it("warns about the overwrite and keeps the action locked until the exact name is typed", async () => {
		const user = userEvent.setup();
		const restore = vi.fn(() => ({
			ok: true,
			runId: "brn_1",
			serviceId: "svc_1",
			status: "running",
		}));
		const { callsTo } = renderWithApi(
			<RestoreDialog run={run} onOpenChange={() => undefined} />,
			{ "backup.restore": restore },
			["backup:restore"],
		);
		expect(screen.getByText("This overwrites the live database.")).toBeTruthy();
		const confirm = screen.getByRole("button", {
			name: "Replace data and restore",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);

		await user.type(screen.getByLabelText(/Type orders-db to confirm/), "orders");
		expect(confirm.disabled).toBe(true);
		await user.type(screen.getByLabelText(/Type orders-db to confirm/), "-db");
		expect(confirm.disabled).toBe(false);

		await user.click(confirm);
		await waitFor(() => expect(callsTo("backup.restore")).toHaveLength(1));
		expect(callsTo("backup.restore")[0]?.input).toEqual({ runId: "brn_1", confirm: "orders-db" });
	});

	it("shows the API's refusal in the dialog instead of closing it", async () => {
		const user = userEvent.setup();
		const onOpenChange = vi.fn();
		renderWithApi(
			<RestoreDialog run={run} onOpenChange={onOpenChange} />,
			{
				"backup.restore": () => {
					throw new Error("The database is not running. Start it before restoring.");
				},
			},
			["backup:restore"],
		);
		await user.type(screen.getByLabelText(/Type orders-db to confirm/), "orders-db");
		await user.click(screen.getByRole("button", { name: "Replace data and restore" }));
		expect(await screen.findByText(/not running\. Start it before restoring/)).toBeTruthy();
		expect(onOpenChange).not.toHaveBeenCalledWith(false);
	});

	it("closes as soon as the restore has started instead of waiting for it to finish", async () => {
		const user = userEvent.setup();
		const onOpenChange = vi.fn();
		renderWithApi(
			<RestoreDialog run={run} onOpenChange={onOpenChange} />,
			{
				"backup.restore": () => ({
					ok: true,
					runId: "brn_1",
					serviceId: "svc_1",
					status: "running",
				}),
			},
			["backup:restore"],
		);
		await user.type(screen.getByLabelText(/Type orders-db to confirm/), "orders-db");
		await user.click(screen.getByRole("button", { name: "Replace data and restore" }));
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("warns about overwriting a volume and needs the service name while it may be running", async () => {
		const user = userEvent.setup();
		const restore = vi.fn(() => ({
			ok: true,
			runId: "brn_2",
			serviceId: "svc_2",
			status: "running",
		}));
		const { callsTo } = renderWithApi(
			<RestoreDialog run={volumeRun} onOpenChange={() => undefined} />,
			{ "backup.restore": restore },
			["backup:restore"],
		);
		expect(screen.getByText("This overwrites the files in the volume.")).toBeTruthy();
		const confirm = screen.getByRole("button", {
			name: "Overwrite volume and restore",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		await user.type(screen.getByLabelText(/Type shop to confirm/), "shop");
		expect(confirm.disabled).toBe(false);
		await user.click(confirm);
		await waitFor(() => expect(callsTo("backup.restore")).toHaveLength(1));
		expect(callsTo("backup.restore")[0]?.input).toEqual({ runId: "brn_2", confirm: "shop" });
	});

	it("restores a volume of a stopped service without typing and sends no confirmation", async () => {
		const user = userEvent.setup();
		const { callsTo } = renderWithApi(
			<RestoreDialog run={{ ...volumeRun, serviceStopped: true }} onOpenChange={() => undefined} />,
			{
				"backup.restore": () => ({
					ok: true,
					runId: "brn_2",
					serviceId: "svc_2",
					status: "running",
				}),
			},
			["backup:restore"],
		);
		expect(screen.queryByLabelText(/Type shop to confirm/)).toBeNull();
		const confirm = screen.getByRole("button", {
			name: "Overwrite volume and restore",
		}) as HTMLButtonElement;
		expect(confirm.disabled).toBe(false);
		await user.click(confirm);
		await waitFor(() => expect(callsTo("backup.restore")).toHaveLength(1));
		expect(callsTo("backup.restore")[0]?.input).toEqual({ runId: "brn_2" });
	});
});
