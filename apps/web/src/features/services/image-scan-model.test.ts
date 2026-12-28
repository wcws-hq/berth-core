import type { ImageScanSummary, VulnFinding } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	filterFindings,
	findingsCountLine,
	isScanning,
	NO_FILTER,
	scanButton,
	scanText,
	severityChips,
} from "./image-scan-model";

const scan = (over: Partial<ImageScanSummary> = {}): ImageScanSummary => ({
	state: "found",
	image: "nginx:1.27",
	scannedAt: "2026-11-16T10:00:00.000Z",
	dbUpdatedAt: null,
	counts: { critical: 1, high: 12, medium: 3, low: 0 },
	fixable: { critical: 0, high: 9, medium: 0, low: 0 },
	stale: false,
	message: null,
	...over,
});

const finding = (over: Partial<VulnFinding>): VulnFinding => ({
	id: "CVE-2026-0001",
	pkg: "openssl",
	installedVersion: "3.0.1",
	fixedVersion: "3.0.2",
	severity: "high",
	title: "A title",
	...over,
});

const list: VulnFinding[] = [
	finding({ id: "CVE-2026-0003", pkg: "zlib", severity: "low", fixedVersion: null }),
	finding({ id: "CVE-2026-0001", pkg: "OpenSSL", severity: "high" }),
	finding({ id: "CVE-2026-0002", pkg: "glibc", severity: "critical", fixedVersion: null }),
	finding({ id: "CVE-2026-0004", pkg: "libxml2", severity: "high", fixedVersion: null }),
];

const ids = (f: VulnFinding[]) => f.map((x) => x.id);

describe("filterFindings", () => {
	it("sorts the most severe first and keeps the scanner's order within a severity", () => {
		expect(ids(filterFindings(list, NO_FILTER))).toEqual([
			"CVE-2026-0002",
			"CVE-2026-0001",
			"CVE-2026-0004",
			"CVE-2026-0003",
		]);
	});

	it("does not reorder or mutate the input", () => {
		const copy = [...list];
		filterFindings(list, NO_FILTER);
		expect(list).toEqual(copy);
	});

	it("combines severity, fixable only and search", () => {
		expect(ids(filterFindings(list, { ...NO_FILTER, severity: "high" }))).toEqual([
			"CVE-2026-0001",
			"CVE-2026-0004",
		]);
		expect(ids(filterFindings(list, { ...NO_FILTER, fixableOnly: true }))).toEqual([
			"CVE-2026-0001",
		]);
		expect(
			ids(filterFindings(list, { severity: "high", fixableOnly: false, query: "xml" })),
		).toEqual(["CVE-2026-0004"]);
		expect(
			ids(filterFindings(list, { severity: "high", fixableOnly: true, query: "xml" })),
		).toEqual([]);
	});

	it("searches the id and the package, ignoring case and surrounding spaces", () => {
		expect(ids(filterFindings(list, { ...NO_FILTER, query: " openssl " }))).toEqual([
			"CVE-2026-0001",
		]);
		expect(ids(filterFindings(list, { ...NO_FILTER, query: "cve-2026-0003" }))).toEqual([
			"CVE-2026-0003",
		]);
		expect(filterFindings(list, { ...NO_FILTER, query: "nothing" })).toEqual([]);
	});
});

describe("findingsCountLine", () => {
	const counts = { critical: 1, high: 12, medium: 3, low: 0 };
	it("says how many of the listed pass the filter", () => {
		expect(findingsCountLine(4, 16, { ...counts, high: 12 }, 200)).toBe("Showing 4 of 16 listed.");
	});

	it("adds the scanner total when it kept fewer than it found", () => {
		expect(findingsCountLine(2, 10, { critical: 0, high: 300, medium: 0, low: 0 }, 200)).toBe(
			"Showing 2 of 10 listed. The scanner reports 300 in total; the list keeps the most severe 200.",
		);
	});

	it("has no total to add without counts", () => {
		expect(findingsCountLine(0, 0, null, 200)).toBe("Showing 0 of 0 listed.");
	});
});

describe("severityChips", () => {
	it("shows a count per severity and the fixable number only when there is one", () => {
		expect(severityChips(scan()).map((c) => c.text)).toEqual([
			"1 critical",
			"12 high, 9 fixable",
			"3 medium",
			"0 low",
		]);
	});

	it("has no chips without counts", () => {
		expect(severityChips(scan({ counts: null, fixable: null }))).toEqual([]);
	});
});

describe("scan text and button", () => {
	it("says plainly that an old agent cannot scan, ignoring the message", () => {
		expect(scanText(scan({ state: "too_old", message: "x" }))).toBe(
			"This server's agent is too old to scan images. Update the agent first.",
		);
	});

	it("shows the message for failed and unsupported, with a fallback", () => {
		expect(scanText(scan({ state: "failed", message: "Out of disk." }))).toBe("Out of disk.");
		expect(scanText(scan({ state: "unsupported", message: null })).length).toBeGreaterThan(0);
	});

	it("explains an unscanned service that cannot be scanned yet, and falls back to a plain line", () => {
		expect(scanText(scan({ state: "unscanned", message: "Deploy it first." }))).toBe(
			"Deploy it first.",
		);
		expect(scanText(scan({ state: "unscanned", message: null }))).toBe("Not scanned yet.");
	});

	it("offers Scan now to someone who may update, disabled while scanning", () => {
		expect(scanButton(scan({ state: "clean" }), true)).toEqual({
			label: "Scan now",
			disabled: false,
		});
		expect(scanButton(scan({ state: "scanning" }), true)).toEqual({
			label: "Scanning...",
			disabled: true,
		});
		expect(isScanning(scan({ state: "scanning" }))).toBe(true);
		expect(isScanning(scan({ state: "clean" }))).toBe(false);
	});

	it("offers no button without permission or for a service that cannot be scanned", () => {
		expect(scanButton(scan({ state: "clean" }), false)).toBeNull();
		expect(scanButton(scan({ state: "too_old" }), true)).toBeNull();
		expect(scanButton(scan({ state: "unsupported" }), true)).toBeNull();
	});
});
