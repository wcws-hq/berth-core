import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ImageScanView, VulnFinding } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import { renderWithApi } from "../../../test/trpc-harness";
import { ImageScanPanel, ScanFixBadge } from "./image-scan";

const finding = (over: Partial<VulnFinding>): VulnFinding => ({
	id: "CVE-2026-0001",
	pkg: "openssl",
	installedVersion: "3.0.1",
	fixedVersion: "3.0.2",
	severity: "high",
	title: "Buffer overflow in the parser",
	...over,
});

const findings = [
	finding({ id: "CVE-2026-0002", pkg: "glibc", severity: "critical", fixedVersion: null }),
	finding({ id: "CVE-2026-0001", pkg: "openssl", severity: "high" }),
	finding({ id: "CVE-2026-0004", pkg: "libxml2", severity: "high", fixedVersion: null }),
	finding({ id: "CVE-2026-0003", pkg: "zlib", severity: "low" }),
];

const view = (over: Partial<ImageScanView> = {}): ImageScanView => ({
	state: "found",
	image: "nginx:1.27",
	scannedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
	dbUpdatedAt: "2026-11-15T00:00:00.000Z",
	counts: { critical: 1, high: 2, medium: 0, low: 1 },
	fixable: { critical: 0, high: 1, medium: 0, low: 1 },
	stale: false,
	message: null,
	findings,
	...over,
});

function open(
	scan: ImageScanView,
	permissions: readonly string[] = ["service:update"],
	extra: Record<string, (input: unknown) => unknown> = {},
) {
	return renderWithApi(
		<ImageScanPanel serviceId="svc_1" scan={scan} />,
		{ "service.get": () => ({}), ...extra },
		permissions,
	);
}

const rowIds = () =>
	within(screen.getByRole("table", { name: "Vulnerability findings" }))
		.getAllByRole("row")
		.slice(1)
		.map((r) => within(r).getAllByRole("cell")[0]?.textContent);

describe("ImageScanPanel", () => {
	it("shows counts with fixable numbers, the scan time, the database date and the plain wording", async () => {
		open(view());
		expect(await screen.findByText("2 high, 1 fixable")).toBeTruthy();
		expect(screen.getByText("1 critical")).toBeTruthy();
		expect(screen.getByText("Last scanned 2h ago")).toBeTruthy();
		expect(screen.getByText(/Vulnerability database from/)).toBeTruthy();
		expect(screen.getByText(/a clean result is not a guarantee/)).toBeTruthy();
	});

	it("lists findings with the fix or 'No fix yet' and the full title on hover", async () => {
		open(view());
		const table = await screen.findByRole("table", { name: "Vulnerability findings" });
		expect(rowIds()).toEqual(["CVE-2026-0002", "CVE-2026-0001", "CVE-2026-0004", "CVE-2026-0003"]);
		expect(within(table).getAllByText("No fix yet")).toHaveLength(2);
		expect(within(table).getAllByText("3.0.2")).toHaveLength(2);
		expect(
			within(table).getAllByText("Buffer overflow in the parser")[0]?.getAttribute("title"),
		).toBe("Buffer overflow in the parser");
		expect(screen.getByText("Showing 4 of 4 listed.")).toBeTruthy();
	});

	it("combines severity, fixable only and search, and keeps the count line right", async () => {
		const user = userEvent.setup();
		open(view());
		await screen.findByRole("table", { name: "Vulnerability findings" });

		await user.click(screen.getByRole("radio", { name: "High" }));
		expect(rowIds()).toEqual(["CVE-2026-0001", "CVE-2026-0004"]);
		expect(screen.getByText("Showing 2 of 4 listed.")).toBeTruthy();

		await user.click(screen.getByRole("checkbox", { name: "Fixable only" }));
		expect(rowIds()).toEqual(["CVE-2026-0001"]);

		await user.click(screen.getByRole("checkbox", { name: "Fixable only" }));
		await user.type(screen.getByRole("textbox", { name: "Search findings" }), "XML");
		expect(rowIds()).toEqual(["CVE-2026-0004"]);

		await user.click(screen.getByRole("checkbox", { name: "Fixable only" }));
		expect(screen.queryByRole("table", { name: "Vulnerability findings" })).toBeNull();
		expect(screen.getByText("Showing 0 of 4 listed.")).toBeTruthy();
	});

	it("says the scanner found more than the list keeps", async () => {
		open(view({ counts: { critical: 1, high: 300, medium: 0, low: 1 } }));
		expect(
			await screen.findByText(
				"Showing 4 of 4 listed. The scanner reports 302 in total; the list keeps the most severe 200.",
			),
		).toBeTruthy();
	});

	it("tells an old agent plainly, with no button and no findings", async () => {
		open(view({ state: "too_old", counts: null, fixable: null, findings: [], scannedAt: null }));
		expect(
			await screen.findByText(
				"This server's agent is too old to scan images. Update the agent first.",
			),
		).toBeTruthy();
		await waitFor(() => expect(screen.queryByRole("button", { name: /Scan/ })).toBeNull());
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("disables the button while a scan runs", async () => {
		open(view({ state: "scanning", findings: [] }));
		const button = await screen.findByRole("button", { name: "Scanning..." });
		await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
	});

	it("scans without a confirmation, with the service id", async () => {
		const user = userEvent.setup();
		const { callsTo } = open(view({ state: "clean", findings: [] }), ["service:update"], {
			"service.scanImage": () => view({ state: "scanning", findings: [] }),
		});
		await user.click(await screen.findByRole("button", { name: "Scan now" }));
		await waitFor(() => expect(callsTo("service.scanImage")).toHaveLength(1));
		expect(callsTo("service.scanImage")[0]?.input).toEqual({ id: "svc_1" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("gives a user without service:update no button", async () => {
		const { callsTo } = open(view({ state: "clean", findings: [] }), ["service:read"]);
		await waitFor(() => expect(callsTo("me.get")).toHaveLength(1));
		await screen.findByText("No known issues found.");
		await waitFor(() => expect(screen.queryByRole("button", { name: "Scan now" })).toBeNull());
	});

	it("notes a result from before the last deployment", async () => {
		open(view({ stale: true }));
		expect(await screen.findByText("Scanned before the last deployment, scan again.")).toBeTruthy();
	});
});

describe("ScanFixBadge", () => {
	const summary = (over: Partial<ImageScanView>) => {
		const { findings: _findings, ...rest } = view(over);
		return rest;
	};

	it("shows only for a critical or high issue that has a fix in a current scan", () => {
		const fix = { critical: 0, high: 1, medium: 0, low: 0 };
		const { rerender } = renderWithApi(<ScanFixBadge scan={summary({ fixable: fix })} />, {});
		expect(screen.getByText("Fix available")).toBeTruthy();
		for (const scan of [
			summary({ fixable: fix, stale: true }),
			summary({ fixable: { critical: 0, high: 0, medium: 2, low: 1 } }),
			summary({ state: "clean", counts: null, fixable: null }),
			null,
		]) {
			rerender(<ScanFixBadge scan={scan} />);
			expect(screen.queryByText("Fix available")).toBeNull();
		}
	});
});
